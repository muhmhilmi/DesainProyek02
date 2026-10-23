import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sameSecret, rateLimit, requestId, securityHeaders } from './security.mjs';
import {
  initStorage, closeStorage, getStorageMode,
  getDevice, listDevices, upsertDeviceFromTelemetry, touchDeviceHeartbeat,
  getDeviceConfig, saveDeviceConfig, findReadingByEventId, getRecentReadingsForTrend,
  insertReading, listReadingsSince, listReadings, appendEvent, listEvents,
  appendAudit, listAudit, findAlertByRule, saveAlert, deleteAlert, insertAlert,
  listAlerts, updateAlertState,
} from './storage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function loadEnvFile() {
  try {
    const content = await fs.readFile(path.join(ROOT, '.env'), 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || Object.hasOwn(process.env, match[1])) continue;
      let value = match[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      process.env[match[1]] = value;
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
await loadEnvFile();
const PORT = Number(process.env.PORT || 3001);
const DEVICE_KEY = process.env.LEWS_API_KEY || '';
const OPERATOR_KEY = process.env.STRATA_OPERATOR_KEY || '';
const MAX_BODY = 64 * 1024;
const MAX_EVENTS = 10000;
const MAX_AUDIT = 20000;
const DEFAULT_CONFIG = {
  sampling_interval_sec: 1,
  offline_after_sec: 20,
  alert_persistence_samples: 3,
  thresholds: {
    tilt_deg: { warn: 1.5, alert: 3, critical: 5 },
    soil_moisture_pct: { warn: 60, alert: 75, critical: 90 },
    rain_rate_mm_h: { warn: 20, alert: 40, critical: 70 },
    vibration_mps2: { warn: 0.8, alert: 1.5, critical: 3 },
  },
  soil_calibration: { enabled: false, dry_raw: null, wet_raw: null },
};
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const finite = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const nowIso = () => new Date().toISOString();
const operatorSessions = new Map();
const liveClients = new Map();

function badRequest(message) { const error = new Error(message); error.status = 400; return error; }
function safeDate(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) throw badRequest('timestamp tidak valid');
  return d.toISOString();
}
function mergeConfig(deviceConfig = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...deviceConfig,
    thresholds: Object.fromEntries(Object.entries(DEFAULT_CONFIG.thresholds).map(([key, value]) => [key, { ...value, ...(deviceConfig.thresholds?.[key] || {}) }])),
    soil_calibration: { ...DEFAULT_CONFIG.soil_calibration, ...(deviceConfig.soil_calibration || {}) },
  };
}
async function getConfig(deviceId) {
  const row = await getDeviceConfig(deviceId);
  return mergeConfig(row?.config);
}
function deviceStatus(device, now = Date.now()) {
  if (!device?.last_seen) return { state: 'never_connected', online: false, age_sec: null };
  const age = Math.max(0, (now - new Date(device.last_seen).getTime()) / 1000);
  const offlineAfter = Number(device.offline_after_sec || DEFAULT_CONFIG.offline_after_sec);
  if (age <= Math.max(5, offlineAfter / 2)) return { state: 'online', online: true, age_sec: Math.round(age) };
  if (age <= offlineAfter) return { state: 'degraded', online: true, age_sec: Math.round(age) };
  return { state: 'offline', online: false, age_sec: Math.round(age) };
}
function deviceAuth(req, deviceId) {
  if (!DEVICE_KEY) return process.env.NODE_ENV !== 'production';
  const supplied = req.headers['x-device-key'] || req.headers['x-api-key'] || '';
  return sameSecret(supplied, DEVICE_KEY) || sameSecret(supplied, `${deviceId}:${DEVICE_KEY}`);
}
function operatorAuth(req) {
  if (!OPERATOR_KEY) return process.env.NODE_ENV !== 'production';
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const token = bearer || String(req.headers['x-operator-session'] || '');
  const expiresAt = operatorSessions.get(token);
  if (!expiresAt || expiresAt < Date.now()) { operatorSessions.delete(token); return false; }
  return true;
}
function send(res, status, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...securityHeaders(),
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-API-Key, X-Operator-Key, X-Operator-Session, Authorization, X-Request-ID',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    ...extra,
  });
  res.end(JSON.stringify(body));
}
async function parseBody(req) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BODY) throw badRequest('payload terlalu besar');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_BODY) throw badRequest('payload terlalu besar');
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw badRequest('JSON request tidak valid'); }
}
function broadcast(deviceId, eventName, payload) {
  const clients = liveClients.get(deviceId);
  if (!clients?.size) return;
  const packet = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try { res.write(packet); } catch { clients.delete(res); }
  }
}
function registerStream(req, res, deviceId, requestIdValue) {
  if (!deviceId || deviceId.length > 100) return send(res, 400, { error: 'device_id tidak valid', request_id: requestIdValue });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Request-ID',
  });
  res.write(`retry: 1500\nevent: connected\ndata: ${JSON.stringify({ device_id: deviceId, server_time: nowIso() })}\n\n`);
  if (!liveClients.has(deviceId)) liveClients.set(deviceId, new Set());
  liveClients.get(deviceId).add(res);
  const keepAlive = setInterval(() => { try { res.write(`: keepalive ${Date.now()}\n\n`); } catch { /* client disconnected */ } }, 20000);
  const remove = () => {
    clearInterval(keepAlive);
    const clients = liveClients.get(deviceId);
    clients?.delete(res);
    if (clients && !clients.size) liveClients.delete(deviceId);
  };
  res.on('close', remove);
  res.on('error', remove);
}
function calculateSoilPct(raw, calibration) {
  if (!finite(raw) || !calibration?.enabled || !finite(calibration.dry_raw) || !finite(calibration.wet_raw) || calibration.dry_raw === calibration.wet_raw) return null;
  return clamp(((calibration.dry_raw - raw) / (calibration.dry_raw - calibration.wet_raw)) * 100, 0, 100);
}
function calculateTilt(ax, ay, az) {
  if (![ax, ay, az].every(finite)) return null;
  const roll = Math.atan2(ay, Math.sqrt(ax * ax + az * az)) * 180 / Math.PI;
  const pitch = Math.atan2(-ax, az) * 180 / Math.PI;
  return Math.max(Math.abs(roll), Math.abs(pitch));
}
function calculateVibration(ax, ay, az) {
  if (![ax, ay, az].every(finite)) return null;
  return Math.abs(Math.sqrt(ax * ax + ay * ay + az * az) - 9.80665);
}
function parameterScore(value, threshold) {
  if (!finite(value)) return null;
  if (value <= threshold.warn) return 25 * value / Math.max(threshold.warn, 1e-9);
  if (value <= threshold.alert) return 25 + 25 * (value - threshold.warn) / Math.max(threshold.alert - threshold.warn, 1e-9);
  if (value <= threshold.critical) return 50 + 25 * (value - threshold.alert) / Math.max(threshold.critical - threshold.alert, 1e-9);
  return 100;
}
function evaluateRisk(reading, config) {
  const entries = [
    ['tilt_deg', reading.tilt_deg, config.thresholds.tilt_deg, 0.45],
    ['soil_moisture_pct', reading.soil_moisture_pct, config.thresholds.soil_moisture_pct, 0.35],
    ['rain_rate_mm_h', reading.rain_rate_mm_h, config.thresholds.rain_rate_mm_h, 0.10],
    ['vibration_mps2', reading.vibration_mps2, config.thresholds.vibration_mps2, 0.10],
  ];
  let weighted = 0, total = 0;
  const factors = {};
  for (const [key, value, threshold, weight] of entries) {
    const score = parameterScore(value, threshold);
    if (score == null) continue;
    factors[key] = { value, score: Math.round(score), weight };
    weighted += score * weight;
    total += weight;
  }
  if (!total) return { score: null, status: 'belum_ada_data', factors };
  const score = Math.round(weighted / total);
  const status = score <= 25 ? 'aman' : score <= 50 ? 'waspada' : score <= 75 ? 'siaga' : 'awas';
  return { score, status, factors };
}
function normalize(payload, config) {
  const deviceId = String(payload.device_id || '').trim();
  if (!deviceId || deviceId.length > 100) throw badRequest('device_id wajib diisi dan maksimal 100 karakter');
  if (payload.sequence != null && (!Number.isInteger(payload.sequence) || payload.sequence < 0)) throw badRequest('sequence tidak valid');
  const ax = finite(payload.accel_x_mps2) ? payload.accel_x_mps2 : null;
  const ay = finite(payload.accel_y_mps2) ? payload.accel_y_mps2 : null;
  const az = finite(payload.accel_z_mps2) ? payload.accel_z_mps2 : null;
  const rawSoil = finite(payload.soil_moisture_raw) ? payload.soil_moisture_raw : null;
  const eventId = String(payload.event_id || randomUUID());
  const reading = {
    id: eventId,
    event_id: eventId,
    sequence: payload.sequence ?? null,
    device_id: deviceId,
    timestamp: safeDate(payload.timestamp),
    received_at: nowIso(),
    message_type: String(payload.message_type || 'telemetry'),
    accel_x_mps2: ax, accel_y_mps2: ay, accel_z_mps2: az,
    gyro_x_dps: finite(payload.gyro_x_dps) ? payload.gyro_x_dps : null,
    gyro_y_dps: finite(payload.gyro_y_dps) ? payload.gyro_y_dps : null,
    gyro_z_dps: finite(payload.gyro_z_dps) ? payload.gyro_z_dps : null,
    tilt_deg: finite(payload.tilt_deg) ? Math.abs(payload.tilt_deg) : calculateTilt(ax, ay, az),
    vibration_mps2: finite(payload.vibration_mps2) ? Math.max(0, payload.vibration_mps2) : calculateVibration(ax, ay, az),
    soil_moisture_raw: rawSoil,
    soil_moisture_pct: finite(payload.soil_moisture_pct) ? clamp(payload.soil_moisture_pct, 0, 100) : calculateSoilPct(rawSoil, config.soil_calibration),
    rain_raw: finite(payload.rain_raw) ? payload.rain_raw : null,
    rain_rate_mm_h: finite(payload.rain_rate_mm_h) ? Math.max(0, payload.rain_rate_mm_h) : null,
    battery_voltage: finite(payload.battery_voltage) ? payload.battery_voltage : null,
    battery_pct: finite(payload.battery_pct) ? clamp(payload.battery_pct, 0, 100) : null,
    wifi_rssi_dbm: finite(payload.wifi_rssi_dbm) ? payload.wifi_rssi_dbm : null,
    sensor_temp_c: finite(payload.sensor_temp_c) ? payload.sensor_temp_c : null,
    firmware_version: payload.firmware_version ? String(payload.firmware_version) : null,
    buffered_records: Number.isInteger(payload.buffered_records) ? Math.max(0, payload.buffered_records) : 0,
  };
  return { ...reading, ...evaluateRisk(reading, config) };
}
async function updateTrend(reading) {
  if (!finite(reading.tilt_deg)) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null };
  const recent = await getRecentReadingsForTrend(reading.device_id, 11);
  recent.push(reading);
  if (recent.length < 3) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null };
  const first = recent[0], last = recent.at(-1);
  const minutes = (new Date(last.timestamp).getTime() - new Date(first.timestamp).getTime()) / 60000;
  if (minutes <= 0) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null };
  return { tilt_slope_deg_per_min: (last.tilt_deg - first.tilt_deg) / minutes, tilt_delta_deg: last.tilt_deg - first.tilt_deg };
}
async function appendEventRecord(type, deviceId, payload = {}, requestIdValue = null) {
  const event = { id: randomUUID(), timestamp: nowIso(), request_id: requestIdValue, type, device_id: deviceId, ...payload };
  await appendEvent(event, MAX_EVENTS);
  broadcast(deviceId, 'event', { type: 'event', event });
  return event;
}
async function appendAuditRecord(req, action, actor, target, detail = {}) {
  const audit = { id: randomUUID(), timestamp: nowIso(), request_id: requestId(req), actor, action, target, ip: req.socket.remoteAddress || null, detail };
  await appendAudit(audit, MAX_AUDIT);
  return audit;
}
async function evaluateAlerts(reading, config, trend, requestIdValue) {
  const thresholds = config.thresholds;
  const rules = [];
  if (reading.tilt_deg != null && reading.tilt_deg >= thresholds.tilt_deg.critical) rules.push({ code: 'TILT_CRITICAL', severity: 'critical', message: `Kemiringan ${reading.tilt_deg.toFixed(2)}° melewati ambang kritis.` });
  else if (reading.tilt_deg != null && reading.tilt_deg >= thresholds.tilt_deg.warn) rules.push({ code: 'TILT_WARNING', severity: 'warning', message: `Kemiringan ${reading.tilt_deg.toFixed(2)}° melewati ambang waspada.` });
  if (reading.soil_moisture_pct != null && reading.soil_moisture_pct >= thresholds.soil_moisture_pct.critical) rules.push({ code: 'SOIL_CRITICAL', severity: 'critical', message: `Kelembapan tanah ${reading.soil_moisture_pct.toFixed(1)}% berada pada level kritis.` });
  if (reading.rain_rate_mm_h != null && reading.rain_rate_mm_h >= thresholds.rain_rate_mm_h.critical) rules.push({ code: 'RAIN_CRITICAL', severity: 'critical', message: `Intensitas hujan ${reading.rain_rate_mm_h.toFixed(1)} mm/j melewati ambang kritis.` });
  if (reading.vibration_mps2 != null && reading.vibration_mps2 >= thresholds.vibration_mps2.critical) rules.push({ code: 'VIBRATION_CRITICAL', severity: 'critical', message: `Perubahan percepatan ${reading.vibration_mps2.toFixed(2)} m/s² melewati ambang kritis.` });
  if (['siaga', 'awas'].includes(reading.status)) rules.push({ code: 'RISK_STATE', severity: reading.status, message: `Indeks risiko ${reading.status} dengan skor ${reading.score}/100.` });
  if (trend.tilt_slope_deg_per_min != null && trend.tilt_slope_deg_per_min >= 0.08) rules.push({ code: 'TILT_TREND', severity: 'warning', message: `Tren kemiringan meningkat ${trend.tilt_slope_deg_per_min.toFixed(3)}°/menit.` });

  for (const rule of rules) {
    const active = await findAlertByRule(reading.device_id, rule.code, ['active', 'acknowledged']);
    if (active) {
      const updated = { ...active, last_seen: reading.timestamp, count: (active.count || 1) + 1, score: reading.score, latest_value: reading.tilt_deg };
      await saveAlert(updated);
      broadcast(reading.device_id, 'alert', { type: 'alert', alert: updated });
      continue;
    }
    const previous = await findAlertByRule(reading.device_id, rule.code, ['candidate']);
    const count = (previous?.count || 0) + 1;
    const required = Math.max(1, Number(config.alert_persistence_samples || 1));
    if (count < required) {
      const candidate = {
        id: previous?.id || randomUUID(), device_id: reading.device_id, rule_code: rule.code,
        severity: rule.severity, state: 'candidate', created_at: previous?.created_at || reading.timestamp,
        last_seen: reading.timestamp, count, message: rule.message, score: reading.score,
      };
      await saveAlert(candidate);
      continue;
    }
    if (previous) await deleteAlert(previous.id);
    const alert = {
      id: randomUUID(), device_id: reading.device_id, rule_code: rule.code, severity: rule.severity,
      state: 'active', created_at: reading.timestamp, last_seen: reading.timestamp,
      count, score: reading.score, latest_value: reading.tilt_deg, message: rule.message,
    };
    await insertAlert(alert);
    await appendEventRecord('alert.created', reading.device_id, { alert_id: alert.id, rule_code: rule.code, severity: rule.severity, message: rule.message }, requestIdValue);
    broadcast(reading.device_id, 'alert', { type: 'alert', alert });
  }
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const rid = requestId(req);
  const requestStartedAt = Date.now();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...securityHeaders(), 'Access-Control-Allow-Origin': CORS_ORIGIN,
      'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-API-Key, X-Operator-Key, X-Operator-Session, Authorization, X-Request-ID',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    });
    return res.end();
  }
  const rate = rateLimit(req);
  if (!rate.allowed) return send(res, 429, { error: 'rate limit exceeded', request_id: rid }, { 'Retry-After': String(rate.resetInSec) });

  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { ok: true, service: 'strata-lews-api', time: nowIso(), storage: getStorageMode(), version: 'mongodb-realtime-v1', security: { device_auth: !!DEVICE_KEY, operator_auth: !!OPERATOR_KEY }, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/session') {
      const authenticated = operatorAuth(req);
      return send(res, authenticated ? 200 : 401, { authenticated, request_id: rid });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (!OPERATOR_KEY && process.env.NODE_ENV !== 'production') return send(res, 200, { authenticated: true, token: 'development-session', expires_in_sec: 28800, request_id: rid });
      const p = await parseBody(req);
      if (!OPERATOR_KEY || !sameSecret(String(p.key || ''), OPERATOR_KEY)) return send(res, 401, { error: 'Kunci operator tidak valid', request_id: rid });
      const token = randomUUID() + randomUUID().replaceAll('-', '');
      operatorSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
      return send(res, 200, { authenticated: true, token, expires_in_sec: 28800, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      return registerStream(req, res, url.searchParams.get('device_id') || 'LEWS-001', rid);
    }
    if (req.method === 'POST' && url.pathname === '/api/telemetry') {
      const payload = await parseBody(req);
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const config = await getConfig(String(payload.device_id || '').trim());
      const reading = normalize(payload, config);
      const duplicate = await findReadingByEventId(reading.event_id);
      if (duplicate) {
        await appendEventRecord('telemetry.duplicate', reading.device_id, { event_id: reading.event_id, sequence: reading.sequence }, rid);
        return send(res, 200, { accepted: true, duplicate: true, event_id: reading.event_id, request_id: rid });
      }
      const existingDevice = await getDevice(reading.device_id);
      if (existingDevice?.last_sequence != null && reading.sequence != null && reading.sequence <= existingDevice.last_sequence) {
        return send(res, 409, { error: 'sequence sudah pernah diterima', last_sequence: existingDevice.last_sequence, request_id: rid });
      }
      const sequenceGap = existingDevice?.last_sequence != null && reading.sequence != null && reading.sequence > existingDevice.last_sequence + 1 ? reading.sequence - existingDevice.last_sequence - 1 : 0;
      const trend = await updateTrend(reading);
      reading.tilt_slope_deg_per_min = trend.tilt_slope_deg_per_min;
      reading.tilt_delta_deg = trend.tilt_delta_deg;
      reading.sequence_gap_before = sequenceGap;
      reading.data_quality = {
        sequence_gap: sequenceGap > 0,
        derived_values: { tilt: reading.tilt_deg != null && !finite(payload.tilt_deg), vibration: reading.vibration_mps2 != null && !finite(payload.vibration_mps2) },
        calibrated: { soil: reading.soil_moisture_pct != null, rain: reading.rain_rate_mm_h != null, battery: reading.battery_pct != null },
      };
      reading.ingest_latency_ms = Math.max(0, Date.now() - requestStartedAt);
      await insertReading(reading);
      // Push immediately after the reading is durable; dashboard does not wait for a polling cycle.
      broadcast(reading.device_id, 'telemetry', { type: 'telemetry', reading, server_time: nowIso() });
      await upsertDeviceFromTelemetry(reading, DEFAULT_CONFIG);
      await evaluateAlerts(reading, config, trend, rid);
      await appendEventRecord('telemetry.accepted', reading.device_id, { event_id: reading.event_id, sequence: reading.sequence, sequence_gap: sequenceGap }, rid);
      return send(res, 201, { accepted: true, event_id: reading.event_id, sequence: reading.sequence, timestamp: reading.timestamp, score: reading.score, status: reading.status, trend, sequence_gap: sequenceGap, server_latency_ms: Math.max(0, Date.now() - requestStartedAt), request_id: rid });
    }
    if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
      const payload = await parseBody(req);
      if (!payload.device_id) throw badRequest('device_id wajib diisi');
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const timestamp = nowIso();
      await touchDeviceHeartbeat(payload, timestamp);
      await appendEventRecord('device.heartbeat', payload.device_id, { firmware_version: payload.firmware_version || null, buffered_records: payload.buffered_records ?? null }, rid);
      return send(res, 200, { ok: true, timestamp, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/devices') {
      const devices = await listDevices();
      return send(res, 200, devices.map(device => ({ ...device, status: deviceStatus(device) })));
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001';
      const hours = clamp(Number(url.searchParams.get('hours') || 24), 1, 168);
      const cutoff = new Date(Date.now() - hours * 3600e3).toISOString();
      const [readings, device, alerts, events, audit, config] = await Promise.all([
        listReadingsSince(deviceId, cutoff, 5000), getDevice(deviceId), listAlerts(deviceId, false, 100),
        listEvents(deviceId, 100), listAudit(deviceId, 100), getConfig(deviceId),
      ]);
      const latest = readings.at(-1) || null;
      const complete = readings.filter(row => [row.tilt_deg, row.vibration_mps2].every(finite)).length;
      const avgLatency = readings.length ? Math.round(readings.reduce((sum, row) => sum + (Number(row.ingest_latency_ms) || 0), 0) / readings.length) : null;
      const risk = latest ? { score: latest.score ?? null, status: latest.status || 'belum_ada_data', factors: latest.factors || {} } : { score: null, status: 'belum_ada_data', factors: {} };
      return send(res, 200, {
        device: device ? { ...device, status: deviceStatus(device) } : null,
        latest, readings, alerts, events, audit, config, risk, telemetryCount: readings.length,
        dataQuality: {
          completePct: readings.length ? Math.round(complete / readings.length * 100) : null,
          total: readings.length,
          sequenceGaps: readings.filter(row => row.data_quality?.sequence_gap || row.sequence_gap_before > 0).length,
          avgIngestLatencyMs: avgLatency,
          latestIngestLatencyMs: latest?.ingest_latency_ms ?? null,
        },
        server_time: nowIso(), request_id: rid,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/telemetry') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001';
      const limit = clamp(Number(url.searchParams.get('limit') || 200), 1, 2000);
      const readings = await listReadings(deviceId, limit);
      return send(res, 200, { data: readings, total: readings.length, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/alerts') return send(res, 200, { data: await listAlerts(null, false, 500), request_id: rid });
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/alerts/')) {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const id = decodeURIComponent(url.pathname.split('/').pop());
      const payload = await parseBody(req);
      const nextState = ['active', 'acknowledged', 'resolved'].includes(payload.state) ? payload.state : null;
      if (!nextState) throw badRequest('state alert tidak valid');
      const changed = await updateAlertState(id, nextState, payload.user || 'operator');
      if (!changed) return send(res, 404, { error: 'alert tidak ditemukan', request_id: rid });
      await appendEventRecord(`alert.${nextState}`, changed.device_id, { alert_id: id }, rid);
      await appendAuditRecord(req, `alert.${nextState}`, payload.user || 'operator', { type: 'alert', id, device_id: changed.device_id }, { rule_code: changed.rule_code });
      broadcast(changed.device_id, 'alert', { type: 'alert', alert: changed });
      return send(res, 200, { ...changed, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001';
      return send(res, 200, await getConfig(deviceId));
    }
    if (req.method === 'PATCH' && url.pathname === '/api/config') {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const payload = await parseBody(req);
      const deviceId = String(payload.device_id || '').trim();
      if (!deviceId) throw badRequest('device_id wajib diisi');
      const config = mergeConfig(payload.config || {});
      await saveDeviceConfig({ device_id: deviceId, updated_at: nowIso(), config });
      await appendAuditRecord(req, 'config.update', payload.user || 'operator', { type: 'device', device_id: deviceId }, { config });
      return send(res, 200, config);
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return send(res, 200, { data: await listEvents(null, 1000), request_id: rid });
    if (req.method === 'GET' && url.pathname === '/api/audit') {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      return send(res, 200, { data: await listAudit(null, 1000), request_id: rid });
    }
    return send(res, 404, { error: 'Route tidak ditemukan', request_id: rid });
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error(`[${rid}]`, error);
    return send(res, status, { error: status >= 500 ? 'Kesalahan internal backend atau database' : error.message, request_id: rid });
  }
}

if (process.env.NODE_ENV === 'production') {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI wajib diisi pada production.');
  if (!DEVICE_KEY || !OPERATOR_KEY) throw new Error('LEWS_API_KEY dan STRATA_OPERATOR_KEY wajib diisi pada production.');
}
const storageMode = await initStorage({ rootDir: ROOT });
const server = http.createServer(handle);
server.requestTimeout = 15000;
server.headersTimeout = 16000;
server.keepAliveTimeout = 5000;
server.listen(PORT, '0.0.0.0', () => console.log(`STRATA LEWS API listening on http://0.0.0.0:${PORT} [${storageMode}]`));

async function shutdown() {
  console.log('\n[shutdown] closing API and storage…');
  for (const clients of liveClients.values()) for (const response of clients) response.end();
  server.close(async () => { await closeStorage(); process.exit(0); });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
