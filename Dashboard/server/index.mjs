import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sameSecret, rateLimit, requestId, securityHeaders } from './security.mjs';
import {
  initStorage, closeStorage, getStorageMode,
  getDevice, listDevices, upsertDeviceFromTelemetry, touchDeviceHeartbeat, updateDeviceMeta,
  getDeviceConfig, saveDeviceConfig, findReadingByEventId,
  insertReading, listReadingsSince, listReadings, getLatestLiveReading, appendEvent, listEvents,
  appendAudit, listAudit, findAlertByRule, saveAlert, deleteAlert, insertAlert,
  listAlerts, updateAlertState,
} from './storage.mjs';
import {
  DEFAULT_CONFIG, mergeConfig, soilPercent, absoluteTilt, tiltChange, tiltRate,
  legacyVibrationG, buildAssessment,
} from './risk.mjs';
import { loadModel, modelInfo, predict } from './ml.mjs';
import { LEVELS, levelIndex } from '../shared/levels.mjs';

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
const API_VERSION = 'strata-4level-ml-v2';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const finite = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const num = v => (finite(v) ? v : null);
const nowIso = () => new Date().toISOString();
const operatorSessions = new Map();
const liveClients = new Map();

function badRequest(message) { const error = new Error(message); error.status = 400; return error; }
function safeDate(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) throw badRequest('timestamp tidak valid');
  return d.toISOString();
}
async function getConfig(deviceId) {
  const row = await getDeviceConfig(deviceId);
  return mergeConfig(row?.config);
}
async function storeConfig(deviceId, config) {
  await saveDeviceConfig({ device_id: deviceId, updated_at: nowIso(), config });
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
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': CORS_ORIGIN,
  'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-API-Key, X-Operator-Key, X-Operator-Session, Authorization, X-Request-ID',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
};
function send(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...securityHeaders(), ...CORS_HEADERS, ...extra });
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
  // Kirim ke pendengar device tersebut dan ke pendengar "semua node" (*).
  const packet = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const key of [deviceId, '*']) {
    const clients = liveClients.get(key);
    if (!clients?.size) continue;
    for (const res of clients) { try { res.write(packet); } catch { clients.delete(res); } }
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

// ---------------------------------------------------------------------------
// Normalisasi payload ESP32 -> reading + fitur
// ---------------------------------------------------------------------------
function normalize(payload) {
  const deviceId = String(payload.device_id || '').trim();
  if (!deviceId || deviceId.length > 100) throw badRequest('device_id wajib diisi dan maksimal 100 karakter');
  if (payload.sequence != null && (!Number.isInteger(payload.sequence) || payload.sequence < 0)) throw badRequest('sequence tidak valid');
  const eventId = String(payload.event_id || randomUUID());
  const mpuValid = payload.mpu_valid === false ? false : [payload.accel_x_mps2, payload.accel_y_mps2, payload.accel_z_mps2].every(finite) ? true : null;
  const distance = finite(payload.distance_cm) && payload.distance_cm >= 0 ? payload.distance_cm : null;
  return {
    id: eventId,
    event_id: eventId,
    sequence: payload.sequence ?? null,
    device_id: deviceId,
    timestamp: safeDate(payload.timestamp),
    received_at: nowIso(),
    message_type: String(payload.message_type || 'telemetry'),
    trigger: payload.trigger ? String(payload.trigger).slice(0, 40) : 'interval',
    mpu_valid: mpuValid,
    accel_x_mps2: num(payload.accel_x_mps2), accel_y_mps2: num(payload.accel_y_mps2), accel_z_mps2: num(payload.accel_z_mps2),
    gyro_x_dps: num(payload.gyro_x_dps), gyro_y_dps: num(payload.gyro_y_dps), gyro_z_dps: num(payload.gyro_z_dps),
    vibration_rms_g: finite(payload.vibration_rms_g) ? Math.max(0, payload.vibration_rms_g) : null,
    vibration_p2p_g: finite(payload.vibration_p2p_g) ? Math.max(0, payload.vibration_p2p_g) : null,
    window_samples: Number.isInteger(payload.window_samples) ? payload.window_samples : null,
    soil_moisture_raw: num(payload.soil_moisture_raw),
    soil_moisture_pct: finite(payload.soil_moisture_pct) ? clamp(payload.soil_moisture_pct, 0, 100) : null,
    distance_cm: distance,
    distance_min_cm: finite(payload.distance_min_cm) && payload.distance_min_cm >= 0 ? payload.distance_min_cm : null,
    debris_detected: typeof payload.debris_detected === 'boolean' ? payload.debris_detected
      : typeof payload.distance_alarm === 'boolean' ? payload.distance_alarm : null,
    battery_voltage: num(payload.battery_voltage),
    battery_pct: finite(payload.battery_pct) ? clamp(payload.battery_pct, 0, 100) : null,
    wifi_rssi_dbm: num(payload.wifi_rssi_dbm),
    sensor_temp_c: num(payload.sensor_temp_c),
    firmware_version: payload.firmware_version ? String(payload.firmware_version) : null,
    buffered_records: Number.isInteger(payload.buffered_records) ? Math.max(0, payload.buffered_records) : 0,
  };
}

async function enrich(reading, config, requestIdValue) {
  const { accel_x_mps2: ax, accel_y_mps2: ay, accel_z_mps2: az } = reading;
  // Kelembapan tanah
  let soilSource = 'device';
  if (reading.soil_moisture_pct == null) {
    reading.soil_moisture_pct = soilPercent(reading.soil_moisture_raw, config.soil_calibration);
    soilSource = reading.soil_moisture_pct == null ? (reading.soil_moisture_raw != null ? 'uncalibrated' : 'missing') : (config.soil_calibration.source || 'calibrated');
  }
  // Kemiringan relatif terhadap baseline pemasangan
  reading.tilt_deg = absoluteTilt(ax, ay, az);
  if (!reading.backfill && reading.tilt_deg != null && !config.tilt_baseline) {
    config.tilt_baseline = { x: ax, y: ay, z: az, set_at: reading.timestamp, source: 'auto' };
    await storeConfig(reading.device_id, config);
    await appendEventRecord('baseline.auto_set', reading.device_id, { tilt_deg: reading.tilt_deg }, requestIdValue);
  }
  reading.tilt_baseline_set_at = config.tilt_baseline?.set_at || null;
  reading.tilt_change_deg = tiltChange(ax, ay, az, config.tilt_baseline);

  // Laju kemiringan dari pembacaan dalam window tren dengan baseline yang sama.
  const windowMin = Number(config.trend_window_min || 30);
  const since = new Date(new Date(reading.timestamp).getTime() - windowMin * 60000).toISOString();
  const recent = (await listReadingsSince(reading.device_id, since, 400))
    .filter(r => Date.parse(r.timestamp) <= Date.parse(reading.timestamp)
      && r.tilt_baseline_set_at === reading.tilt_baseline_set_at && finite(r.tilt_change_deg));
  const points = [...recent, reading].filter(r => finite(r.tilt_change_deg)).map(r => ({ t: new Date(r.timestamp).getTime(), v: r.tilt_change_deg }));
  reading.tilt_rate_deg_per_h = tiltRate(points);

  // Getaran: firmware baru mengirim RMS window; firmware lama hanya sampel sesaat.
  let vibrationSource = 'window';
  if (reading.vibration_rms_g == null) {
    reading.vibration_rms_g = legacyVibrationG(ax, ay, az);
    vibrationSource = reading.vibration_rms_g == null ? 'missing' : 'instantaneous';
  }
  // Jika firmware tidak mengirim status debris, hitung dari jarak.
  if (reading.debris_detected == null && reading.distance_cm != null) reading.debris_detected = reading.distance_cm <= config.debris.distance_cm;

  const features = {
    soil_moisture_pct: reading.soil_moisture_pct,
    tilt_change_deg: reading.tilt_change_deg,
    tilt_rate_deg_per_h: reading.tilt_rate_deg_per_h ?? (reading.tilt_change_deg != null ? 0 : null),
    vibration_rms_g: reading.vibration_rms_g,
    vibration_p2p_g: reading.vibration_p2p_g,
  };
  const ml = config.ml?.enabled === false ? null : predict(features);
  const assessment = buildAssessment({
    ...features,
    tilt_rate_deg_per_h: reading.tilt_rate_deg_per_h,
    debris_detected: reading.debris_detected,
    distance_cm: reading.distance_cm,
    mpu_valid: reading.mpu_valid,
    soil_source: soilSource,
    vibration_source: vibrationSource,
    baseline_source: config.tilt_baseline?.source,
  }, config, ml);

  reading.level = assessment.level;
  reading.level_index = assessment.level_index;
  reading.assessment = { ...assessment, evaluated_at: nowIso() };
  reading.data_quality = {
    soil_source: soilSource,
    vibration_source: vibrationSource,
    baseline_source: config.tilt_baseline?.source || null,
    mpu_valid: reading.mpu_valid,
    ultrasonic_valid: reading.distance_cm != null,
  };
  return reading;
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

// ---------------------------------------------------------------------------
// Alert berbasis level
// ---------------------------------------------------------------------------
async function evaluateAlerts(reading, config, requestIdValue) {
  const a = reading.assessment;
  const rules = [];
  if (levelIndex(reading.level) >= 1) {
    rules.push({
      code: `STATUS_${reading.level.toUpperCase()}`,
      severity: reading.level,
      message: `${LEVELS[reading.level].label}: ${a.summary}`,
      immediate: reading.level === 'longsor',
    });
  }
  if (reading.mpu_valid === false) {
    rules.push({ code: 'SENSOR_MPU_FAULT', severity: 'sensor', message: 'Sensor MPU tidak terbaca; kemiringan dan getaran tidak dapat dinilai.' });
  }
  const firing = new Set(rules.map(r => r.code));

  // Persistensi harus berturut-turut: kandidat yang tidak muncul lagi dibuang.
  const candidates = (await listAlerts(reading.device_id, true, 200)).filter(x => x.state === 'candidate' && !firing.has(x.rule_code));
  for (const stale of candidates) await deleteAlert(stale.id);

  for (const rule of rules) {
    const detail = { level: reading.level, reasons: a.reasons.slice(0, 5), source: a.source, reading_id: reading.id };
    const active = await findAlertByRule(reading.device_id, rule.code, ['active', 'acknowledged']);
    if (active) {
      const updated = { ...active, last_seen: reading.timestamp, count: (active.count || 1) + 1, message: rule.message, ...detail };
      await saveAlert(updated);
      broadcast(reading.device_id, 'alert', { type: 'alert', alert: updated });
      continue;
    }
    const previous = await findAlertByRule(reading.device_id, rule.code, ['candidate']);
    const count = (previous?.count || 0) + 1;
    const required = rule.immediate ? 1 : Math.max(1, Number(config.alert_persistence_samples || 1));
    if (count < required) {
      await saveAlert({
        id: previous?.id || randomUUID(), device_id: reading.device_id, rule_code: rule.code,
        severity: rule.severity, state: 'candidate', created_at: previous?.created_at || reading.timestamp,
        last_seen: reading.timestamp, count, message: rule.message, ...detail,
      });
      continue;
    }
    if (previous) await deleteAlert(previous.id);
    const alert = {
      id: randomUUID(), device_id: reading.device_id, rule_code: rule.code, severity: rule.severity,
      state: 'active', created_at: reading.timestamp, last_seen: reading.timestamp, count, message: rule.message, ...detail,
    };
    await insertAlert(alert);
    await appendEventRecord('alert.created', reading.device_id, { alert_id: alert.id, rule_code: rule.code, severity: rule.severity, message: rule.message }, requestIdValue);
    broadcast(reading.device_id, 'alert', { type: 'alert', alert });
  }
}

// ---------------------------------------------------------------------------
// Validasi perubahan konfigurasi dari dashboard
// ---------------------------------------------------------------------------
function sanitizeConfigPatch(patch, current) {
  const next = mergeConfig({ ...current, ...patch, thresholds: { ...current.thresholds, ...(patch.thresholds || {}) } });
  for (const [key, t] of Object.entries(next.thresholds)) {
    const order = ['waspada', 'siaga', 'longsor'].filter(k => t[k] != null);
    for (const k of order) if (!finite(Number(t[k])) || Number(t[k]) < 0) throw badRequest(`Ambang ${key}.${k} tidak valid`);
    for (let i = 1; i < order.length; i++) if (Number(t[order[i]]) <= Number(t[order[i - 1]])) throw badRequest(`Ambang ${key} harus naik: ${order.join(' < ')}`);
    order.forEach(k => { t[k] = Number(t[k]); });
  }
  const cal = next.soil_calibration;
  if (cal.enabled && (!finite(Number(cal.dry_raw)) || !finite(Number(cal.wet_raw)) || Number(cal.dry_raw) === Number(cal.wet_raw))) throw badRequest('Kalibrasi tanah: nilai kering dan basah harus angka dan berbeda');
  cal.dry_raw = Number(cal.dry_raw); cal.wet_raw = Number(cal.wet_raw);
  if (patch.soil_calibration) cal.source = 'calibrated';
  next.debris.distance_cm = Number(next.debris.distance_cm);
  if (!finite(next.debris.distance_cm) || next.debris.distance_cm <= 0) throw badRequest('Ambang jarak kotak debris tidak valid');
  if (!['hybrid', 'advisory'].includes(next.ml.mode)) throw badRequest('Mode ML harus hybrid atau advisory');
  next.ml.min_confidence = clamp(Number(next.ml.min_confidence) || 0.6, 0.3, 0.99);
  next.alert_persistence_samples = clamp(Math.round(Number(next.alert_persistence_samples) || 1), 1, 20);
  next.trend_window_min = clamp(Math.round(Number(next.trend_window_min) || 30), 5, 240);
  next.tilt_baseline = current.tilt_baseline; // baseline hanya lewat endpoint khusus
  return next;
}

function slimModelInfo() {
  const info = modelInfo();
  if (!info.available) return info;
  const { feature_ranges, ...rest } = info;
  return rest;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const rid = requestId(req);
  const requestStartedAt = Date.now();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...securityHeaders(), ...CORS_HEADERS });
    return res.end();
  }
  const previewRequest = req.method === 'POST' && url.pathname === '/api/telemetry/preview';
  const rate = previewRequest ? rateLimit(req, 300, 'preview') : rateLimit(req);
  if (!rate.allowed) return send(res, 429, { error: 'rate limit exceeded', request_id: rid }, { 'Retry-After': String(rate.resetInSec) });

  try {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/health') {
      return send(res, 200, { ok: true, service: 'strata-lews-api', time: nowIso(), storage: getStorageMode(), version: API_VERSION, ml: modelInfo().available, security: { device_auth: !!DEVICE_KEY, operator_auth: !!OPERATOR_KEY }, request_id: rid });
    }
    if (req.method === 'GET' && p === '/api/auth/session') {
      const authenticated = operatorAuth(req);
      return send(res, authenticated ? 200 : 401, { authenticated, request_id: rid });
    }
    if (req.method === 'POST' && p === '/api/auth/login') {
      if (!OPERATOR_KEY && process.env.NODE_ENV !== 'production') return send(res, 200, { authenticated: true, token: 'development-session', expires_in_sec: 28800, request_id: rid });
      const body = await parseBody(req);
      if (!OPERATOR_KEY || !sameSecret(String(body.key || ''), OPERATOR_KEY)) return send(res, 401, { error: 'Kunci operator tidak valid', request_id: rid });
      const token = randomUUID() + randomUUID().replaceAll('-', '');
      operatorSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
      return send(res, 200, { authenticated: true, token, expires_in_sec: 28800, request_id: rid });
    }
    if (req.method === 'GET' && p === '/api/stream') {
      return registerStream(req, res, url.searchParams.get('device_id') || 'LEWS-001', rid);
    }
    if (previewRequest) {
      const payload = await parseBody(req);
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const reading = normalize(payload);
      if (reading.device_id === '*' || reading.event_id.length > 160) throw badRequest('ID preview tidak valid');
      const preview = {
        device_id: reading.device_id, event_id: reading.event_id,
        soil_moisture_raw: reading.soil_moisture_raw, distance_cm: reading.distance_cm,
        debris_detected: reading.debris_detected,
        tilt_deg: reading.mpu_valid ? absoluteTilt(reading.accel_x_mps2, reading.accel_y_mps2, reading.accel_z_mps2) : null,
        sample_age_ms: Number.isInteger(payload.sample_age_ms) && payload.sample_age_ms >= 0
          ? payload.sample_age_ms : null,
        server_latency_ms: Date.now() - requestStartedAt,
      };
      broadcast(reading.device_id, 'sensor-preview', { type: 'sensor-preview', preview });
      return send(res, 202, { accepted: true, event_id: preview.event_id });
    }
    if (req.method === 'POST' && p === '/api/telemetry/backfill') {
      const payload = await parseBody(req);
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const reading = normalize(payload);
      const duplicate = await findReadingByEventId(reading.event_id);
      if (duplicate) return send(res, 200, { accepted: true, duplicate: true, backfill: true, event_id: reading.event_id, request_id: rid });
      const config = await getConfig(reading.device_id);
      reading.backfill = true;
      await enrich(reading, config, rid);
      reading.sequence_gap_before = 0;
      reading.data_quality.sequence_gap = false;
      reading.ingest_latency_ms = Math.max(0, Date.now() - requestStartedAt);
      await insertReading(reading);
      // Historical replay must never advance last_sequence/last_seen, alter
      // current risk state, trigger live alarms, or emit a live telemetry frame.
      return send(res, 201, {
        accepted: true, backfill: true, event_id: reading.event_id,
        sequence: reading.sequence, timestamp: reading.timestamp,
        request_id: rid,
      });
    }
    if (req.method === 'POST' && p === '/api/telemetry') {
      const payload = await parseBody(req);
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const reading = normalize(payload);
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
      const config = await getConfig(reading.device_id);
      await enrich(reading, config, rid);
      reading.sequence_gap_before = sequenceGap;
      reading.data_quality.sequence_gap = sequenceGap > 0;
      reading.ingest_latency_ms = Math.max(0, Date.now() - requestStartedAt);
      await insertReading(reading);
      const previousLevel = existingDevice?.last_level ?? null;
      await upsertDeviceFromTelemetry(reading, DEFAULT_CONFIG);
      if (reading.level && reading.level !== previousLevel) {
        await appendEventRecord('level.changed', reading.device_id, { from: previousLevel, to: reading.level, summary: reading.assessment.summary, sequence: reading.sequence }, rid);
      }
      await evaluateAlerts(reading, config, rid);
      await appendEventRecord('telemetry.accepted', reading.device_id, { event_id: reading.event_id, sequence: reading.sequence, sequence_gap: sequenceGap, level: reading.level }, rid);
      // Emit live telemetry only after persistence, device state and alerts are consistent.
      broadcast(reading.device_id, 'telemetry', {
        type: 'telemetry', reading, server_time: nowIso(), server_latency_ms: Date.now() - requestStartedAt,
      });
      return send(res, 201, {
        accepted: true, event_id: reading.event_id, sequence: reading.sequence, timestamp: reading.timestamp,
        level: reading.level, summary: reading.assessment.summary, ml_level: reading.assessment.ml?.level ?? null,
        sequence_gap: sequenceGap, server_latency_ms: Math.max(0, Date.now() - requestStartedAt), request_id: rid,
      });
    }
    if (req.method === 'POST' && p === '/api/heartbeat') {
      const payload = await parseBody(req);
      if (!payload.device_id) throw badRequest('device_id wajib diisi');
      if (!deviceAuth(req, payload.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const timestamp = nowIso();
      await touchDeviceHeartbeat(payload, timestamp);
      await appendEventRecord('device.heartbeat', payload.device_id, { firmware_version: payload.firmware_version || null, buffered_records: payload.buffered_records ?? null }, rid);
      return send(res, 200, { ok: true, timestamp, request_id: rid });
    }
    if (req.method === 'GET' && p === '/api/devices') {
      const devices = await listDevices();
      return send(res, 200, devices.map(device => ({ ...device, status: deviceStatus(device) })));
    }
    const deviceMatch = p.match(/^\/api\/devices\/([^/]+)(\/baseline)?$/);
    if (deviceMatch && req.method === 'PATCH' && !deviceMatch[2]) {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const deviceId = decodeURIComponent(deviceMatch[1]);
      const body = await parseBody(req);
      const patch = {};
      for (const key of ['name', 'location', 'village', 'district', 'notes']) if (body[key] != null) patch[key] = String(body[key]).slice(0, 160);
      for (const key of ['latitude', 'longitude']) if (body[key] != null && body[key] !== '') {
        const v = Number(body[key]);
        if (!finite(v) || (key === 'latitude' ? Math.abs(v) > 90 : Math.abs(v) > 180)) throw badRequest(`${key} tidak valid`);
        patch[key] = v;
      }
      const updated = await updateDeviceMeta(deviceId, patch);
      if (!updated) return send(res, 404, { error: 'perangkat tidak ditemukan', request_id: rid });
      await appendAuditRecord(req, 'device.update', body.user || 'operator', { type: 'device', device_id: deviceId }, patch);
      return send(res, 200, { ...updated, status: deviceStatus(updated) });
    }
    if (deviceMatch && req.method === 'POST' && deviceMatch[2]) {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const deviceId = decodeURIComponent(deviceMatch[1]);
      const body = await parseBody(req);
      const config = await getConfig(deviceId);
      if (body.mode === 'clear') {
        config.tilt_baseline = null;
      } else {
        const latest = (await listReadings(deviceId, 20)).find(r => [r.accel_x_mps2, r.accel_y_mps2, r.accel_z_mps2].every(finite));
        if (!latest) throw badRequest('Belum ada pembacaan akselerometer untuk dijadikan posisi awal');
        config.tilt_baseline = { x: latest.accel_x_mps2, y: latest.accel_y_mps2, z: latest.accel_z_mps2, set_at: nowIso(), source: 'operator', from_reading: latest.id };
      }
      await storeConfig(deviceId, config);
      await appendAuditRecord(req, body.mode === 'clear' ? 'baseline.clear' : 'baseline.set', body.user || 'operator', { type: 'device', device_id: deviceId }, { baseline: config.tilt_baseline });
      await appendEventRecord(body.mode === 'clear' ? 'baseline.cleared' : 'baseline.set', deviceId, {}, rid);
      return send(res, 200, config);
    }
    if (req.method === 'GET' && p === '/api/dashboard') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001';
      const hours = clamp(Number(url.searchParams.get('hours') || 24), 1, 168);
      const cutoff = new Date(Date.now() - hours * 3600e3).toISOString();
      const [readings, device, alerts, events, audit, config, latest] = await Promise.all([
        listReadingsSince(deviceId, cutoff, 5000), getDevice(deviceId), listAlerts(deviceId, false, 100),
        listEvents(deviceId, 100), listAudit(deviceId, 100), getConfig(deviceId), getLatestLiveReading(deviceId),
      ]);
      const avgLatency = readings.length ? Math.round(readings.reduce((sum, row) => sum + (Number(row.ingest_latency_ms) || 0), 0) / readings.length) : null;
      return send(res, 200, {
        device: device ? { ...device, status: deviceStatus(device) } : null,
        latest, readings, alerts, events, audit, config, telemetryCount: readings.length,
        ml: slimModelInfo(),
        dataQuality: {
          total: readings.length,
          sequenceGaps: readings.filter(row => row.data_quality?.sequence_gap || row.sequence_gap_before > 0).length,
          avgIngestLatencyMs: avgLatency,
          latestIngestLatencyMs: latest?.ingest_latency_ms ?? null,
        },
        server_time: nowIso(), request_id: rid,
      });
    }
    if (req.method === 'GET' && p === '/api/telemetry') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001';
      const limit = clamp(Number(url.searchParams.get('limit') || 200), 1, 2000);
      const readings = await listReadings(deviceId, limit);
      return send(res, 200, { data: readings, total: readings.length, request_id: rid });
    }
    if (req.method === 'GET' && p === '/api/alerts') return send(res, 200, { data: await listAlerts(null, false, 500), request_id: rid });
    if (req.method === 'PATCH' && p.startsWith('/api/alerts/')) {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const id = decodeURIComponent(p.split('/').pop());
      const body = await parseBody(req);
      const nextState = ['active', 'acknowledged', 'resolved'].includes(body.state) ? body.state : null;
      if (!nextState) throw badRequest('state alert tidak valid');
      const changed = await updateAlertState(id, nextState, body.user || 'operator');
      if (!changed) return send(res, 404, { error: 'alert tidak ditemukan', request_id: rid });
      if (body.note) changed.note = String(body.note).slice(0, 500);
      await appendEventRecord(`alert.${nextState}`, changed.device_id, { alert_id: id }, rid);
      await appendAuditRecord(req, `alert.${nextState}`, body.user || 'operator', { type: 'alert', id, device_id: changed.device_id }, { rule_code: changed.rule_code, note: body.note || null });
      broadcast(changed.device_id, 'alert', { type: 'alert', alert: changed });
      return send(res, 200, { ...changed, request_id: rid });
    }
    if (req.method === 'GET' && p === '/api/config') {
      return send(res, 200, await getConfig(url.searchParams.get('device_id') || 'LEWS-001'));
    }
    if (req.method === 'PATCH' && p === '/api/config') {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const body = await parseBody(req);
      const deviceId = String(body.device_id || '').trim();
      if (!deviceId) throw badRequest('device_id wajib diisi');
      const current = await getConfig(deviceId);
      const config = sanitizeConfigPatch(body.config || {}, current);
      await storeConfig(deviceId, config);
      await appendAuditRecord(req, 'config.update', body.user || 'operator', { type: 'device', device_id: deviceId }, { config: body.config });
      return send(res, 200, config);
    }
    if (req.method === 'GET' && p === '/api/ml') return send(res, 200, slimModelInfo());
    if (req.method === 'POST' && p === '/api/ml/reload') {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication diperlukan atau sesi telah berakhir', request_id: rid });
      const info = await loadModel();
      await appendAuditRecord(req, 'ml.reload', 'operator', { type: 'ml' }, { available: info.available, version: info.version || null });
      return send(res, 200, slimModelInfo());
    }
    if (req.method === 'GET' && p === '/api/events') return send(res, 200, { data: await listEvents(null, 1000), request_id: rid });
    if (req.method === 'GET' && p === '/api/audit') {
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
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY wajib diisi pada production.');
  if (!DEVICE_KEY || !OPERATOR_KEY) throw new Error('LEWS_API_KEY dan STRATA_OPERATOR_KEY wajib diisi pada production.');
}
const storageMode = await initStorage({ rootDir: ROOT });
await loadModel();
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
