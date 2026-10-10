import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sameSecret, rateLimit, requestId, securityHeaders } from './security.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const FILES = {
  readings: path.join(DATA_DIR, 'readings.json'),
  alerts: path.join(DATA_DIR, 'alerts.json'),
  devices: path.join(DATA_DIR, 'devices.json'),
  events: path.join(DATA_DIR, 'events.json'),
  configs: path.join(DATA_DIR, 'configs.json'),
  audit: path.join(DATA_DIR, 'audit.json'),
};
const PORT = Number(process.env.PORT || 3001);
const DEVICE_KEY = process.env.LEWS_API_KEY || '';
const OPERATOR_KEY = process.env.STRATA_OPERATOR_KEY || '';
const MAX_BODY = 64 * 1024;
const MAX_READINGS = 150000;
const MAX_ALERTS = 3000;
const MAX_EVENTS = 10000;
const MAX_AUDIT = 20000;
const DEFAULT_CONFIG = {
  sampling_interval_sec: 5,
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
const locks = new Map();
const finite = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const nowIso = () => new Date().toISOString();
const safeDate = v => { const d = v ? new Date(v) : new Date(); if (Number.isNaN(d.getTime())) throw new Error('timestamp tidak valid'); return d.toISOString(); };

async function ensureStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const initial = { readings: [], alerts: [], devices: [], events: [], configs: [], audit: [] };
  for (const [key, file] of Object.entries(FILES)) {
    try { await fs.access(file); } catch { await atomicWrite(file, initial[key]); }
  }
}
async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
async function atomicWrite(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}
async function withLock(file, fn) {
  const previous = locks.get(file) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const chain = previous.then(() => current);
  locks.set(file, chain);
  await previous;
  try { return await fn(); } finally { release(); if (locks.get(file) === chain) locks.delete(file); }
}
async function updateJson(file, updater) { return withLock(file, async () => { const current = await readJson(file); const next = await updater(current); await atomicWrite(file, next); return next; }); }
function send(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...securityHeaders(), 'Access-Control-Allow-Origin': CORS_ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-API-Key, X-Operator-Key, X-Request-ID', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS', ...extra });
  res.end(JSON.stringify(body));
}
async function parseBody(req) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BODY) throw new Error('payload terlalu besar');
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > MAX_BODY) throw new Error('payload terlalu besar'); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Error('JSON request tidak valid'); }
}
function deviceAuth(req, deviceId) {
  if (!DEVICE_KEY) return true;
  const supplied = req.headers['x-device-key'] || req.headers['x-api-key'] || '';
  return sameSecret(supplied, DEVICE_KEY) || sameSecret(supplied, `${deviceId}:${DEVICE_KEY}`);
}
function operatorAuth(req) {
  if (!OPERATOR_KEY) return true;
  return sameSecret(req.headers['x-operator-key'] || req.headers['x-api-key'] || '', OPERATOR_KEY);
}
function mergeConfig(deviceConfig = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...deviceConfig,
    thresholds: Object.fromEntries(Object.entries(DEFAULT_CONFIG.thresholds).map(([k, v]) => [k, { ...v, ...(deviceConfig.thresholds?.[k] || {}) }])),
    soil_calibration: { ...DEFAULT_CONFIG.soil_calibration, ...(deviceConfig.soil_calibration || {}) },
  };
}
async function getConfig(deviceId) { const cs = await readJson(FILES.configs); return mergeConfig(cs.find(c => c.device_id === deviceId)?.config); }
async function getDevice(deviceId) { const ds = await readJson(FILES.devices); return ds.find(d => d.device_id === deviceId) || null; }
function calculateSoilPct(raw, c) { if (!finite(raw) || !c?.enabled || !finite(c.dry_raw) || !finite(c.wet_raw) || c.dry_raw === c.wet_raw) return null; return clamp(((c.dry_raw - raw) / (c.dry_raw - c.wet_raw)) * 100, 0, 100); }
function calculateTilt(ax, ay, az) { if (![ax, ay, az].every(finite)) return null; const roll = Math.atan2(ay, Math.sqrt(ax * ax + az * az)) * 180 / Math.PI; const pitch = Math.atan2(-ax, az) * 180 / Math.PI; return Math.max(Math.abs(roll), Math.abs(pitch)); }
function calculateVibration(ax, ay, az) { if (![ax, ay, az].every(finite)) return null; return Math.abs(Math.sqrt(ax * ax + ay * ay + az * az) - 9.80665); }
function parameterScore(value, t) { if (!finite(value)) return null; if (value <= t.warn) return 25 * value / Math.max(t.warn, 1e-9); if (value <= t.alert) return 25 + 25 * (value - t.warn) / Math.max(t.alert - t.warn, 1e-9); if (value <= t.critical) return 50 + 25 * (value - t.alert) / Math.max(t.critical - t.alert, 1e-9); return 100; }
function evaluateRisk(r, cfg) {
  const entries = [['tilt_deg', r.tilt_deg, cfg.thresholds.tilt_deg, 0.45], ['soil_moisture_pct', r.soil_moisture_pct, cfg.thresholds.soil_moisture_pct, 0.35], ['rain_rate_mm_h', r.rain_rate_mm_h, cfg.thresholds.rain_rate_mm_h, 0.10], ['vibration_mps2', r.vibration_mps2, cfg.thresholds.vibration_mps2, 0.10]];
  let weighted = 0, total = 0; const factors = {};
  for (const [key, value, threshold, weight] of entries) { const score = parameterScore(value, threshold); if (score == null) continue; factors[key] = { value, score: Math.round(score), weight }; weighted += score * weight; total += weight; }
  if (!total) return { score: null, status: 'belum_ada_data', factors };
  const score = Math.round(weighted / total); const status = score <= 25 ? 'aman' : score <= 50 ? 'waspada' : score <= 75 ? 'siaga' : 'awas'; return { score, status, factors };
}
function normalize(payload, cfg) {
  const deviceId = String(payload.device_id || '').trim(); if (!deviceId) throw new Error('device_id wajib diisi');
  if (payload.sequence != null && (!Number.isInteger(payload.sequence) || payload.sequence < 0)) throw new Error('sequence tidak valid');
  const ax = finite(payload.accel_x_mps2) ? payload.accel_x_mps2 : null, ay = finite(payload.accel_y_mps2) ? payload.accel_y_mps2 : null, az = finite(payload.accel_z_mps2) ? payload.accel_z_mps2 : null;
  const rawSoil = finite(payload.soil_moisture_raw) ? payload.soil_moisture_raw : null;
  const r = {
    id: String(payload.event_id || randomUUID()), event_id: String(payload.event_id || ''), sequence: payload.sequence ?? null, device_id: deviceId,
    timestamp: safeDate(payload.timestamp), received_at: nowIso(), message_type: String(payload.message_type || 'telemetry'),
    accel_x_mps2: ax, accel_y_mps2: ay, accel_z_mps2: az,
    gyro_x_dps: finite(payload.gyro_x_dps) ? payload.gyro_x_dps : null, gyro_y_dps: finite(payload.gyro_y_dps) ? payload.gyro_y_dps : null, gyro_z_dps: finite(payload.gyro_z_dps) ? payload.gyro_z_dps : null,
    tilt_deg: finite(payload.tilt_deg) ? Math.abs(payload.tilt_deg) : calculateTilt(ax, ay, az), vibration_mps2: finite(payload.vibration_mps2) ? Math.max(0, payload.vibration_mps2) : calculateVibration(ax, ay, az),
    soil_moisture_raw: rawSoil, soil_moisture_pct: finite(payload.soil_moisture_pct) ? clamp(payload.soil_moisture_pct, 0, 100) : calculateSoilPct(rawSoil, cfg.soil_calibration),
    rain_raw: finite(payload.rain_raw) ? payload.rain_raw : null, rain_rate_mm_h: finite(payload.rain_rate_mm_h) ? Math.max(0, payload.rain_rate_mm_h) : null,
    battery_voltage: finite(payload.battery_voltage) ? payload.battery_voltage : null, battery_pct: finite(payload.battery_pct) ? clamp(payload.battery_pct, 0, 100) : null,
    wifi_rssi_dbm: finite(payload.wifi_rssi_dbm) ? payload.wifi_rssi_dbm : null, sensor_temp_c: finite(payload.sensor_temp_c) ? payload.sensor_temp_c : null,
    firmware_version: payload.firmware_version ? String(payload.firmware_version) : null, buffered_records: Number.isInteger(payload.buffered_records) ? Math.max(0, payload.buffered_records) : 0,
  };
  const risk = evaluateRisk(r, cfg); return { ...r, ...risk };
}
function deviceStatus(d, now = Date.now()) { if (!d?.last_seen) return { state: 'never_connected', online: false, age_sec: null }; const age = Math.max(0, (now - new Date(d.last_seen).getTime()) / 1000); const off = Number(d.offline_after_sec || DEFAULT_CONFIG.offline_after_sec); if (age <= Math.max(5, off / 2)) return { state: 'online', online: true, age_sec: Math.round(age) }; if (age <= off) return { state: 'degraded', online: true, age_sec: Math.round(age) }; return { state: 'offline', online: false, age_sec: Math.round(age) }; }
async function appendEvent(type, deviceId, payload = {}, reqId = null) { const e = { id: randomUUID(), timestamp: nowIso(), request_id: reqId, type, device_id: deviceId, ...payload }; await updateJson(FILES.events, xs => [e, ...xs].slice(0, MAX_EVENTS)); return e; }
async function appendAudit(req, action, actor, target, detail = {}) { const a = { id: randomUUID(), timestamp: nowIso(), request_id: requestId(req), actor, action, target, ip: req.socket.remoteAddress || null, detail }; await updateJson(FILES.audit, xs => [a, ...xs].slice(0, MAX_AUDIT)); return a; }
async function upsertDevice(r) { await updateJson(FILES.devices, ds => { let d = ds.find(x => x.device_id === r.device_id); if (!d) { d = { device_id: r.device_id, name: r.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: nowIso() }; ds.push(d); } d.last_seen = r.timestamp; d.last_received_at = r.received_at; d.firmware_version = r.firmware_version || d.firmware_version || null; d.sampling_interval_sec = d.sampling_interval_sec || DEFAULT_CONFIG.sampling_interval_sec; d.offline_after_sec = d.offline_after_sec || DEFAULT_CONFIG.offline_after_sec; d.hardware_version = d.hardware_version || 'prototype-v1'; d.last_sequence = r.sequence ?? d.last_sequence ?? null; d.last_buffered_records = r.buffered_records ?? 0; d.last_rssi_dbm = r.wifi_rssi_dbm ?? d.last_rssi_dbm ?? null; return ds; }); }
async function updateTrend(r) { const recent = (await readJson(FILES.readings)).filter(x => x.device_id === r.device_id && finite(x.tilt_deg)).slice(-11); if (!finite(r.tilt_deg)) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null }; recent.push(r); if (recent.length < 3) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null }; const first = recent[0], last = recent.at(-1), minutes = (new Date(last.timestamp) - new Date(first.timestamp)) / 60000; if (minutes <= 0) return { tilt_slope_deg_per_min: null, tilt_delta_deg: null }; return { tilt_slope_deg_per_min: (last.tilt_deg - first.tilt_deg) / minutes, tilt_delta_deg: last.tilt_deg - first.tilt_deg }; }
async function evaluateAlerts(r, cfg, trend, reqId) {
  const t = cfg.thresholds, rules = [];
  if (r.tilt_deg != null && r.tilt_deg >= t.critical) rules.push({ code: 'TILT_CRITICAL', severity: 'critical', message: `Kemiringan ${r.tilt_deg.toFixed(2)}° melewati ambang kritis.` });
  else if (r.tilt_deg != null && r.tilt_deg >= t.warn) rules.push({ code: 'TILT_WARNING', severity: 'warning', message: `Kemiringan ${r.tilt_deg.toFixed(2)}° melewati ambang waspada.` });
  if (r.soil_moisture_pct != null && r.soil_moisture_pct >= t.critical) rules.push({ code: 'SOIL_CRITICAL', severity: 'critical', message: `Kelembapan tanah ${r.soil_moisture_pct.toFixed(1)}% berada pada level kritis.` });
  if (r.rain_rate_mm_h != null && r.rain_rate_mm_h >= t.critical) rules.push({ code: 'RAIN_CRITICAL', severity: 'critical', message: `Intensitas hujan ${r.rain_rate_mm_h.toFixed(1)} mm/j melewati ambang kritis.` });
  if (r.vibration_mps2 != null && r.vibration_mps2 >= t.critical) rules.push({ code: 'VIBRATION_CRITICAL', severity: 'critical', message: `Perubahan percepatan ${r.vibration_mps2.toFixed(2)} m/s² melewati ambang kritis.` });
  if (['siaga', 'awas'].includes(r.status)) rules.push({ code: 'RISK_STATE', severity: r.status, message: `Indeks risiko ${r.status} dengan skor ${r.score}/100.` });
  if (trend.tilt_slope_deg_per_min != null && trend.tilt_slope_deg_per_min >= 0.08) rules.push({ code: 'TILT_TREND', severity: 'warning', message: `Tren kemiringan meningkat ${trend.tilt_slope_deg_per_min.toFixed(3)}°/menit.` });
  await updateJson(FILES.alerts, async alerts => {
    for (const rule of rules) {
      const active = alerts.find(a => a.device_id === r.device_id && a.rule_code === rule.code && ['active', 'acknowledged'].includes(a.state));
      if (active) { active.last_seen = r.timestamp; active.count = (active.count || 1) + 1; active.score = r.score; active.latest_value = r.tilt_deg; continue; }
      const required = Math.max(1, Number(cfg.alert_persistence_samples || 1)); const previous = alerts.find(a => a.device_id === r.device_id && a.rule_code === rule.code && a.state === 'candidate'); const count = (previous?.count || 0) + 1;
      if (count < required) { const c = previous || { id: randomUUID(), device_id: r.device_id, rule_code: rule.code, severity: rule.severity, state: 'candidate', created_at: r.timestamp, count: 0 }; c.count = count; c.last_seen = r.timestamp; c.message = rule.message; c.score = r.score; const i = alerts.findIndex(a => a.id === c.id); if (i >= 0) alerts[i] = c; else alerts.unshift(c); continue; }
      const alert = { id: randomUUID(), device_id: r.device_id, rule_code: rule.code, severity: rule.severity, state: 'active', created_at: r.timestamp, last_seen: r.timestamp, count, score: r.score, latest_value: r.tilt_deg, message: rule.message };
      alerts.unshift(alert); await appendEvent('alert.created', r.device_id, { alert_id: alert.id, rule_code: rule.code, severity: rule.severity, message: rule.message }, reqId);
    }
    const cutoff = Date.now() - Math.max(30, cfg.sampling_interval_sec * 5) * 1000;
    return alerts.filter(a => a.state !== 'candidate' || new Date(a.last_seen).getTime() >= cutoff).slice(0, MAX_ALERTS);
  });
}
async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`), rid = requestId(req);
  if (req.method === 'OPTIONS') { res.writeHead(204, { ...securityHeaders(), 'Access-Control-Allow-Origin': CORS_ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-API-Key, X-Operator-Key, X-Request-ID', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS' }); return res.end(); }
  const rl = rateLimit(req); if (!rl.allowed) return send(res, 429, { error: 'rate limit exceeded', request_id: rid }, { 'Retry-After': String(rl.resetInSec) });
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, service: 'strata-lews-api', time: nowIso(), storage: 'json-persistent', version: 'level3', security: { device_auth: !!DEVICE_KEY, operator_auth: !!OPERATOR_KEY }, request_id: rid });
    if (req.method === 'POST' && url.pathname === '/api/telemetry') {
      const p = await parseBody(req); if (!deviceAuth(req, p.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid });
      const cfg = await getConfig(p.device_id), r = normalize(p, cfg), readings = await readJson(FILES.readings);
      if (r.event_id && readings.some(x => x.event_id === r.event_id)) { await appendEvent('telemetry.duplicate', r.device_id, { event_id: r.event_id, sequence: r.sequence }, rid); return send(res, 200, { accepted: true, duplicate: true, event_id: r.event_id, request_id: rid }); }
      const existing = await getDevice(r.device_id);
      if (existing?.last_sequence != null && r.sequence != null && r.sequence <= existing.last_sequence) return send(res, 409, { error: 'sequence sudah pernah diterima', last_sequence: existing.last_sequence, request_id: rid });
      const gap = existing?.last_sequence != null && r.sequence != null && r.sequence > existing.last_sequence + 1 ? r.sequence - existing.last_sequence - 1 : 0;
      const trend = await updateTrend(r); r.tilt_slope_deg_per_min = trend.tilt_slope_deg_per_min; r.tilt_delta_deg = trend.tilt_delta_deg; r.sequence_gap_before = gap; r.data_quality = { sequence_gap: gap > 0, derived_values: { tilt: r.tilt_deg != null && !finite(p.tilt_deg), vibration: r.vibration_mps2 != null && !finite(p.vibration_mps2) }, calibrated: { soil: r.soil_moisture_pct != null, rain: r.rain_rate_mm_h != null, battery: r.battery_pct != null } };
      await updateJson(FILES.readings, rs => [...rs, r].slice(-MAX_READINGS)); await upsertDevice(r); await evaluateAlerts(r, cfg, trend, rid); await appendEvent('telemetry.accepted', r.device_id, { event_id: r.event_id, sequence: r.sequence, sequence_gap: gap }, rid);
      return send(res, 201, { accepted: true, event_id: r.event_id, sequence: r.sequence, timestamp: r.timestamp, score: r.score, status: r.status, trend, sequence_gap: gap, request_id: rid });
    }
    if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
      const p = await parseBody(req); if (!p.device_id) throw new Error('device_id wajib diisi'); if (!deviceAuth(req, p.device_id)) return send(res, 401, { error: 'device authentication gagal', request_id: rid }); const now = nowIso();
      await updateJson(FILES.devices, ds => { let d = ds.find(x => x.device_id === p.device_id); if (!d) { d = { device_id: p.device_id, name: p.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: now }; ds.push(d); } d.last_seen = now; d.last_received_at = now; d.firmware_version = p.firmware_version || d.firmware_version || null; d.ip_address = p.ip_address || d.ip_address || null; d.last_buffered_records = Number.isInteger(p.buffered_records) ? p.buffered_records : (d.last_buffered_records || 0); return ds; });
      await appendEvent('device.heartbeat', p.device_id, { firmware_version: p.firmware_version || null, buffered_records: p.buffered_records ?? null }, rid); return send(res, 200, { ok: true, timestamp: now, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/devices') { const ds = await readJson(FILES.devices); return send(res, 200, ds.map(d => ({ ...d, status: deviceStatus(d) }))); }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const deviceId = url.searchParams.get('device_id') || 'LEWS-001', hours = clamp(Number(url.searchParams.get('hours') || 24), 1, 168), cutoff = Date.now() - hours * 3600e3;
      const rs = (await readJson(FILES.readings)).filter(r => r.device_id === deviceId && new Date(r.timestamp).getTime() >= cutoff).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp)); const d = await getDevice(deviceId); const status = deviceStatus(d);
      const alerts = (await readJson(FILES.alerts)).filter(a => a.device_id === deviceId && a.state !== 'candidate').slice(0, 100); const events = (await readJson(FILES.events)).filter(e => e.device_id === deviceId).slice(0, 100); const audit = (await readJson(FILES.audit)).filter(a => a.target?.device_id === deviceId).slice(0, 50); const cfg = await getConfig(deviceId); const latest = rs.at(-1) || null; const complete = rs.filter(r => [r.tilt_deg, r.vibration_mps2].every(finite)).length; const quality = rs.length ? Math.round(complete / rs.length * 100) : null; const risk = latest ? { score: latest.score, status: latest.status, factors: latest.factors } : { score: null, status: 'belum_ada_data', factors: {} };
      return send(res, 200, { device: d ? { ...d, status } : null, latest, readings: rs, alerts, events, audit, config: cfg, risk, telemetryCount: rs.length, dataQuality: { completePct: quality, total: rs.length, sequenceGaps: rs.filter(r => r.sequence_gap_before > 0).length }, server_time: nowIso(), request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/telemetry') { const deviceId = url.searchParams.get('device_id') || 'LEWS-001', limit = clamp(Number(url.searchParams.get('limit') || 200), 1, 2000); const rs = (await readJson(FILES.readings)).filter(r => r.device_id === deviceId).slice(-limit).reverse(); return send(res, 200, { data: rs, total: rs.length, request_id: rid }); }
    if (req.method === 'GET' && url.pathname === '/api/alerts') return send(res, 200, { data: (await readJson(FILES.alerts)).filter(a => a.state !== 'candidate').slice(0, 500), request_id: rid });
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/alerts/')) {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication gagal', request_id: rid });
      const id = url.pathname.split('/').pop(), p = await parseBody(req), nextState = ['active', 'acknowledged', 'resolved'].includes(p.state) ? p.state : null; if (!nextState) throw new Error('state alert tidak valid'); let changed = null;
      await updateJson(FILES.alerts, as => as.map(a => { if (a.id !== id) return a; changed = { ...a, state: nextState, updated_at: nowIso(), acknowledged_by: p.user || 'operator' }; return changed; }));
      if (!changed) return send(res, 404, { error: 'alert tidak ditemukan', request_id: rid }); await appendEvent(`alert.${nextState}`, changed.device_id, { alert_id: id }, rid); await appendAudit(req, `alert.${nextState}`, p.user || 'operator', { type: 'alert', id, device_id: changed.device_id }, { rule_code: changed.rule_code }); return send(res, 200, { ...changed, request_id: rid });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') { const deviceId = url.searchParams.get('device_id') || 'LEWS-001'; return send(res, 200, await getConfig(deviceId)); }
    if (req.method === 'PATCH' && url.pathname === '/api/config') {
      if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication gagal', request_id: rid }); const p = await parseBody(req); const deviceId = String(p.device_id || '').trim(); if (!deviceId) throw new Error('device_id wajib diisi'); const next = mergeConfig(p.config || {});
      await updateJson(FILES.configs, cs => { const i = cs.findIndex(c => c.device_id === deviceId); const row = { device_id: deviceId, updated_at: nowIso(), config: next }; if (i >= 0) cs[i] = row; else cs.push(row); return cs; }); await appendAudit(req, 'config.update', p.user || 'operator', { type: 'device', device_id: deviceId }, { config: next }); return send(res, 200, next);
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return send(res, 200, { data: (await readJson(FILES.events)).slice(0, 1000), request_id: rid });
    if (req.method === 'GET' && url.pathname === '/api/audit') { if (!operatorAuth(req)) return send(res, 401, { error: 'operator authentication gagal', request_id: rid }); return send(res, 200, { data: (await readJson(FILES.audit)).slice(0, 1000), request_id: rid }); }
    return send(res, 404, { error: 'Route tidak ditemukan', request_id: rid });
  } catch (e) { return send(res, 400, { error: e.message || 'request tidak valid', request_id: rid }); }
}

await ensureStore();
http.createServer(handle).listen(PORT, () => console.log(`STRATA LEWS API Level 3 listening on http://localhost:${PORT}`));
