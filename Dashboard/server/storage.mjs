import fs from 'node:fs/promises';
import path from 'node:path';

const COLLECTIONS = ['readings', 'alerts', 'devices', 'events', 'configs', 'audit'];
const LIMITS = { readings: 150000, alerts: 3000, events: 10000, audit: 20000 };
let supabaseConfig = null;
let mode = 'json-local';
let dataDir = path.resolve('data');
const locks = new Map();
const filePath = name => path.join(dataDir, `${name}.json`);
const plain = doc => { if (!doc) return null; const { _id, ...rest } = doc; return rest; };
const unwrap = row => row?.data ?? null;
async function rest(table, { method = 'GET', query = {}, body, prefer } = {}) {
  if (!supabaseConfig) throw new Error('Supabase belum dikonfigurasi');
  const url = new URL(`${supabaseConfig.url}/rest/v1/${table}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers = {
    apikey: supabaseConfig.key,
    Authorization: `Bearer ${supabaseConfig.key}`,
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  if (!response.ok) throw new Error(`Supabase ${method} ${table} (${response.status}): ${parsed?.message || parsed?.details || text}`);
  return parsed;
}

export async function initStorage({ rootDir }) {
  dataDir = path.join(rootDir, 'data');
  const localOnly = process.env.STRATA_STORAGE === 'json-local';
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!localOnly && supabaseUrl && serviceKey) {
    supabaseConfig = { url: supabaseUrl.replace(/\/$/, ''), key: serviceKey };
    await rest('strata_devices', { query: { select: 'device_id', limit: '1' } });
    mode = 'supabase-postgres';
    console.log('[storage] Supabase PostgreSQL connected');
    return mode;
  }
  if (!localOnly && process.env.MONGODB_URI) {
    throw new Error('Versi storage ini menggunakan Supabase. Hapus MONGODB_URI dan isi SUPABASE_URL serta SUPABASE_SERVICE_ROLE_KEY.');
  }
  await fs.mkdir(dataDir, { recursive: true });
  for (const name of COLLECTIONS) {
    try { await fs.access(filePath(name)); } catch { await writeAtomic(filePath(name), []); }
  }
  mode = 'json-local';
  console.log(localOnly ? '[storage] Local JSON selected' : '[storage] Supabase credentials unavailable; using local JSON');
  return mode;
}

export function getStorageMode() { return mode; }
export async function closeStorage() { supabaseConfig = null; }
async function readFile(name) { return JSON.parse(await fs.readFile(filePath(name), 'utf8')); }
async function writeAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}
async function updateFile(name, updater) {
  const file = filePath(name);
  const previous = locks.get(name) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const chain = previous.then(() => current);
  locks.set(name, chain);
  await previous;
  try { const rows = await readFile(name); const result = await updater(rows); await writeAtomic(file, result.rows ?? result); return result.value ?? result; }
  finally { release(); if (locks.get(name) === chain) locks.delete(name); }
}


export async function getDevice(deviceId) {
  if (supabaseConfig) { const rows = await rest('strata_devices', { query: { select: 'data', device_id: `eq.${deviceId}`, limit: '1' } }); return unwrap(rows?.[0]); }
  return (await readFile('devices')).find(x => x.device_id === deviceId) || null;
}
export async function listDevices() {
  if (supabaseConfig) { const rows = await rest('strata_devices', { query: { select: 'data', order: 'device_id.asc' } }); return (rows || []).map(unwrap); }
  return (await readFile('devices')).sort((a, b) => a.device_id.localeCompare(b.device_id));
}
export async function upsertDeviceFromTelemetry(r, defaults) {
  const now = new Date().toISOString();
  const current = await getDevice(r.device_id);
  const data = {
    ...(current || {}), device_id: r.device_id,
    name: current?.name || r.device_id,
    location: current?.location || 'Prototype / lokasi belum ditetapkan',
    created_at: current?.created_at || now,
    hardware_version: current?.hardware_version || 'prototype-v1',
    last_seen: r.timestamp, last_received_at: r.received_at,
    last_sequence: r.sequence ?? current?.last_sequence ?? null,
    last_buffered_records: r.buffered_records ?? 0,
    firmware_version: r.firmware_version || current?.firmware_version || null,
    sampling_interval_sec: current?.sampling_interval_sec || defaults.sampling_interval_sec,
    offline_after_sec: current?.offline_after_sec || defaults.offline_after_sec,
    ...(r.wifi_rssi_dbm != null ? { last_rssi_dbm: r.wifi_rssi_dbm } : {}),
    ...(r.level !== undefined ? { last_level: r.level, last_summary: r.assessment?.summary || null, last_level_at: r.timestamp } : {}),
  };
  if (supabaseConfig) { await rest('strata_devices', { method: 'POST', query: { on_conflict: 'device_id' }, body: { device_id: r.device_id, data }, prefer: 'resolution=merge-duplicates,return=minimal' }); return; }
  await updateFile('devices', rows => { const i = rows.findIndex(x => x.device_id === r.device_id); if (i >= 0) rows[i] = data; else rows.push(data); return rows; });
}
export async function touchDeviceHeartbeat(p, now) {
  const current = await getDevice(p.device_id);
  const data = { ...(current || {}), device_id: p.device_id, name: current?.name || p.device_id,
    location: current?.location || 'Prototype / lokasi belum ditetapkan', created_at: current?.created_at || now,
    last_seen: now, last_received_at: now,
    last_buffered_records: Number.isInteger(p.buffered_records) ? p.buffered_records : 0,
    firmware_version: p.firmware_version || current?.firmware_version || null,
    ip_address: p.ip_address || current?.ip_address || null,
    offline_after_sec: current?.offline_after_sec || 45 };
  if (supabaseConfig) { await rest('strata_devices', { method: 'POST', query: { on_conflict: 'device_id' }, body: { device_id: p.device_id, data }, prefer: 'resolution=merge-duplicates,return=minimal' }); return; }
  await updateFile('devices', rows => { const i = rows.findIndex(x => x.device_id === p.device_id); if (i >= 0) rows[i] = data; else rows.push(data); return rows; });
}
export async function getDeviceConfig(deviceId) {
  if (supabaseConfig) { const rows = await rest('strata_configs', { query: { select: 'data', device_id: `eq.${deviceId}`, limit: '1' } }); return unwrap(rows?.[0]); }
  return (await readFile('configs')).find(x => x.device_id === deviceId) || null;
}
export async function saveDeviceConfig(row) {
  if (supabaseConfig) { await rest('strata_configs', { method: 'POST', query: { on_conflict: 'device_id' }, body: { device_id: row.device_id, data: row }, prefer: 'resolution=merge-duplicates,return=minimal' }); return; }
  await updateFile('configs', rows => { const i = rows.findIndex(x => x.device_id === row.device_id); if (i >= 0) rows[i] = row; else rows.push(row); return rows; });
}
export async function findReadingByEventId(eventId) {
  if (!eventId) return null;
  if (supabaseConfig) { const rows = await rest('strata_readings', { query: { select: 'data', event_id: `eq.${eventId}`, limit: '1' } }); return unwrap(rows?.[0]); }
  return (await readFile('readings')).find(x => x.event_id === eventId) || null;
}
export async function getRecentReadingsForTrend(deviceId, limit = 11) {
  if (supabaseConfig) { const rows = await rest('strata_readings', { query: { select: 'data', device_id: `eq.${deviceId}`, order: 'timestamp.desc', limit: String(limit * 3) } }); return (rows || []).map(unwrap).filter(x => typeof x?.tilt_deg === 'number').slice(0, limit).reverse(); }
  return (await readFile('readings')).filter(x => x.device_id === deviceId && typeof x.tilt_deg === 'number' && Number.isFinite(x.tilt_deg)).slice(-limit);
}
export async function insertReading(r) {
  if (supabaseConfig) { await rest('strata_readings', { method: 'POST', body: { event_id: r.event_id, device_id: r.device_id, timestamp: r.timestamp, data: r }, prefer: 'return=minimal' }); return; }
  await updateFile('readings', rows => { if (r.event_id && rows.some(x => x.event_id === r.event_id)) return rows; rows.push(r); return rows.slice(-LIMITS.readings); });
}
export async function listReadingsSince(deviceId, cutoffIso, limit = 5000) {
  if (supabaseConfig) { const rows = await rest('strata_readings', { query: { select: 'data', device_id: `eq.${deviceId}`, timestamp: `gte.${cutoffIso}`, order: 'timestamp.desc', limit: String(limit) } }); return (rows || []).map(unwrap).reverse(); }
  return (await readFile('readings')).filter(r => r.device_id === deviceId && new Date(r.timestamp).getTime() >= new Date(cutoffIso).getTime()).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp)).slice(-limit);
}
export async function getLatestLiveReading(deviceId) {
  if (supabaseConfig) {
    const rows = await rest('strata_readings', { query: {
      select: 'data', device_id: 'eq.' + deviceId,
      data: 'not.cs.{"backfill":true}', order: 'timestamp.desc', limit: '1',
    } });
    return unwrap(rows?.[0]);
  }
  return (await readFile('readings')).reduce((latest, reading) => (
    reading.device_id === deviceId && !reading.backfill
      && (!latest || Date.parse(reading.timestamp) >= Date.parse(latest.timestamp)) ? reading : latest
  ), null);
}

export async function listReadings(deviceId, limit = 200) {
  if (supabaseConfig) { const rows = await rest('strata_readings', { query: { select: 'data', device_id: `eq.${deviceId}`, order: 'timestamp.desc', limit: String(limit) } }); return (rows || []).map(unwrap); }
  return (await readFile('readings')).filter(r => r.device_id === deviceId).slice(-limit).reverse();
}
export async function appendEvent(event, maxEvents = LIMITS.events) {
  if (supabaseConfig) { await rest('strata_events', { method: 'POST', body: { id: event.id, device_id: event.device_id, timestamp: event.timestamp, data: event }, prefer: 'return=minimal' }); return; }
  await updateFile('events', rows => [event, ...rows].slice(0, maxEvents));
}
export async function listEvents(deviceId = null, limit = 1000) {
  if (supabaseConfig) { const query = { select: 'data', order: 'timestamp.desc', limit: String(limit) }; if (deviceId) query.device_id = `eq.${deviceId}`; const rows = await rest('strata_events', { query }); return (rows || []).map(unwrap); }
  return (await readFile('events')).filter(e => !deviceId || e.device_id === deviceId).slice(0, limit);
}
export async function appendAudit(audit, maxAudit = LIMITS.audit) {
  if (supabaseConfig) { await rest('strata_audit', { method: 'POST', body: { id: audit.id, timestamp: audit.timestamp, target_device_id: audit.target?.device_id || null, data: audit }, prefer: 'return=minimal' }); return; }
  await updateFile('audit', rows => [audit, ...rows].slice(0, maxAudit));
}
export async function listAudit(deviceId = null, limit = 1000) {
  if (supabaseConfig) { const query = { select: 'data', order: 'timestamp.desc', limit: String(limit) }; if (deviceId) query.target_device_id = `eq.${deviceId}`; const rows = await rest('strata_audit', { query }); return (rows || []).map(unwrap); }
  return (await readFile('audit')).filter(a => !deviceId || a.target?.device_id === deviceId).slice(0, limit);
}
export async function findAlertByRule(deviceId, ruleCode, states) {
  if (supabaseConfig) { const rows = await rest('strata_alerts', { query: { select: 'data', device_id: `eq.${deviceId}`, rule_code: `eq.${ruleCode}`, state: `in.(${states.join(',')})`, order: 'created_at.desc', limit: '1' } }); return unwrap(rows?.[0]); }
  return (await readFile('alerts')).find(a => a.device_id === deviceId && a.rule_code === ruleCode && states.includes(a.state)) || null;
}
export async function saveAlert(alert) {
  if (supabaseConfig) { await rest('strata_alerts', { method: 'POST', query: { on_conflict: 'id' }, body: { id: alert.id, device_id: alert.device_id, rule_code: alert.rule_code, state: alert.state, created_at: alert.created_at, data: alert }, prefer: 'resolution=merge-duplicates,return=minimal' }); return; }
  await updateFile('alerts', rows => { const i = rows.findIndex(x => x.id === alert.id); if (i >= 0) rows[i] = alert; else rows.unshift(alert); return rows.slice(0, LIMITS.alerts); });
}
export async function deleteAlert(id) {
  if (supabaseConfig) { await rest('strata_alerts', { method: 'DELETE', query: { id: `eq.${id}` }, prefer: 'return=minimal' }); return; }
  await updateFile('alerts', rows => rows.filter(x => x.id !== id));
}
export async function insertAlert(alert) {
  if (supabaseConfig) { await rest('strata_alerts', { method: 'POST', body: { id: alert.id, device_id: alert.device_id, rule_code: alert.rule_code, state: alert.state, created_at: alert.created_at, data: alert }, prefer: 'return=minimal' }); return; }
  await updateFile('alerts', rows => [alert, ...rows].slice(0, LIMITS.alerts));
}
export async function listAlerts(deviceId = null, includeCandidates = false, limit = 100) {
  if (supabaseConfig) { const query = { select: 'data', order: 'created_at.desc', limit: String(limit) }; if (deviceId) query.device_id = `eq.${deviceId}`; if (!includeCandidates) query.state = 'neq.candidate'; const rows = await rest('strata_alerts', { query }); return (rows || []).map(unwrap); }
  return (await readFile('alerts')).filter(a => (!deviceId || a.device_id === deviceId) && (includeCandidates || a.state !== 'candidate')).slice(0, limit);
}
export async function updateAlertState(id, nextState, user) {
  const patch = { state: nextState, updated_at: new Date().toISOString(), acknowledged_by: user || 'operator' };
  if (supabaseConfig) { const current = await rest('strata_alerts', { query: { select: 'data', id: `eq.${id}`, limit: '1' } }); if (!current?.[0]) return null; const changed = { ...current[0].data, ...patch }; await rest('strata_alerts', { method: 'PATCH', query: { id: `eq.${id}` }, body: { state: nextState, data: changed }, prefer: 'return=minimal' }); return changed; }
  let changed = null;
  await updateFile('alerts', rows => { const i = rows.findIndex(x => x.id === id); if (i >= 0) { changed = { ...rows[i], ...patch }; rows[i] = changed; } return rows; });
  return changed;
}

export async function updateDeviceMeta(deviceId, patch) {
  const current = await getDevice(deviceId);
  if (!current) return null;
  const data = { ...current, ...patch, device_id: deviceId };
  if (supabaseConfig) { await rest('strata_devices', { method: 'POST', query: { on_conflict: 'device_id' }, body: { device_id: deviceId, data }, prefer: 'resolution=merge-duplicates,return=minimal' }); return data; }
  await updateFile('devices', rows => { const i = rows.findIndex(x => x.device_id === deviceId); if (i >= 0) rows[i] = data; else rows.push(data); return rows; });
  return data;
}
