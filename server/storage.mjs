import fs from 'node:fs/promises';
import path from 'node:path';
import { MongoClient } from 'mongodb';

const COLLECTIONS = ['readings', 'alerts', 'devices', 'events', 'configs', 'audit'];
const LIMITS = { readings: 150000, alerts: 3000, events: 10000, audit: 20000 };
let client = null;
let db = null;
let mode = 'json-local';
let dataDir = path.resolve('data');
const locks = new Map();
const filePath = name => path.join(dataDir, `${name}.json`);
const plain = doc => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest;
};

export async function initStorage({ rootDir }) {
  dataDir = path.join(rootDir, 'data');
  if (process.env.MONGODB_URI) {
    client = new MongoClient(process.env.MONGODB_URI, {
      maxPoolSize: Number(process.env.MONGODB_MAX_POOL_SIZE || 20),
      minPoolSize: Number(process.env.MONGODB_MIN_POOL_SIZE || 1),
      maxConnecting: 4,
      serverSelectionTimeoutMS: Number(process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS || 8000),
      connectTimeoutMS: 8000,
      socketTimeoutMS: 15000,
      retryWrites: true,
      appName: 'STRATA-LEWS',
    });
    await client.connect();
    db = client.db(process.env.MONGODB_DB_NAME || 'strata_lews');
    await Promise.all([
      db.collection('readings').createIndex({ device_id: 1, timestamp: -1 }),
      db.collection('readings').createIndex({ event_id: 1 }, { unique: true, partialFilterExpression: { event_id: { $type: 'string' } } }),
      db.collection('devices').createIndex({ device_id: 1 }, { unique: true }),
      db.collection('alerts').createIndex({ id: 1 }, { unique: true }),
      db.collection('alerts').createIndex({ device_id: 1, state: 1, created_at: -1 }),
      db.collection('events').createIndex({ device_id: 1, timestamp: -1 }),
      db.collection('events').createIndex({ id: 1 }, { unique: true }),
      db.collection('configs').createIndex({ device_id: 1 }, { unique: true }),
      db.collection('audit').createIndex({ timestamp: -1 }),
      db.collection('audit').createIndex({ id: 1 }, { unique: true }),
    ]);
    mode = 'mongodb-atlas';
    console.log(`[storage] MongoDB connected; database=${db.databaseName}`);
    return mode;
  }

  await fs.mkdir(dataDir, { recursive: true });
  for (const name of COLLECTIONS) {
    try { await fs.access(filePath(name)); }
    catch { await writeAtomic(filePath(name), []); }
  }
  mode = 'json-local';
  console.warn('[storage] MONGODB_URI tidak ditemukan; memakai JSON lokal. Isi .env untuk memakai MongoDB Atlas.');
  return mode;
}

export function getStorageMode() { return mode; }
export async function closeStorage() { if (client) await client.close(); }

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
  try {
    const rows = await readFile(name);
    const result = await updater(rows);
    await writeAtomic(file, result.rows ?? result);
    return result.value ?? result;
  } finally {
    release();
    if (locks.get(name) === chain) locks.delete(name);
  }
}
function col(name) { if (!db) throw new Error('Storage MongoDB belum diinisialisasi'); return db.collection(name); }

export async function getDevice(deviceId) {
  if (db) return plain(await col('devices').findOne({ device_id: deviceId }));
  return (await readFile('devices')).find(x => x.device_id === deviceId) || null;
}
export async function listDevices() {
  if (db) return (await col('devices').find({}).sort({ device_id: 1 }).toArray()).map(plain);
  return (await readFile('devices')).sort((a, b) => a.device_id.localeCompare(b.device_id));
}
export async function upsertDeviceFromTelemetry(r, defaults) {
  const now = new Date().toISOString();
  const set = {
    last_seen: r.timestamp,
    last_received_at: r.received_at,
    last_sequence: r.sequence ?? null,
    last_buffered_records: r.buffered_records ?? 0,
  };
  if (db) {
    if (r.firmware_version) set.firmware_version = r.firmware_version;
    if (r.wifi_rssi_dbm != null) set.last_rssi_dbm = r.wifi_rssi_dbm;
    await col('devices').updateOne(
      { device_id: r.device_id },
      { $set: set, $setOnInsert: { device_id: r.device_id, name: r.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: now, hardware_version: 'prototype-v1', sampling_interval_sec: defaults.sampling_interval_sec, offline_after_sec: defaults.offline_after_sec } },
      { upsert: true },
    );
    return;
  }
  await updateFile('devices', rows => {
    let d = rows.find(x => x.device_id === r.device_id);
    if (!d) { d = { device_id: r.device_id, name: r.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: now, hardware_version: 'prototype-v1' }; rows.push(d); }
    Object.assign(d, set);
    d.firmware_version = r.firmware_version || d.firmware_version || null;
    d.sampling_interval_sec = d.sampling_interval_sec || defaults.sampling_interval_sec;
    d.offline_after_sec = d.offline_after_sec || defaults.offline_after_sec;
    if (r.wifi_rssi_dbm != null) d.last_rssi_dbm = r.wifi_rssi_dbm;
    return rows;
  });
}
export async function touchDeviceHeartbeat(p, now) {
  const set = {
    last_seen: now, last_received_at: now,
    last_buffered_records: Number.isInteger(p.buffered_records) ? p.buffered_records : 0,
  };
  if (p.firmware_version) set.firmware_version = p.firmware_version;
  if (p.ip_address) set.ip_address = p.ip_address;
  if (db) {
    await col('devices').updateOne(
      { device_id: p.device_id },
      { $set: set, $setOnInsert: { device_id: p.device_id, name: p.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: now, offline_after_sec: 20 } },
      { upsert: true },
    );
    return;
  }
  await updateFile('devices', rows => {
    let d = rows.find(x => x.device_id === p.device_id);
    if (!d) { d = { device_id: p.device_id, name: p.device_id, location: 'Prototype / lokasi belum ditetapkan', created_at: now }; rows.push(d); }
    Object.assign(d, set);
    d.firmware_version = p.firmware_version || d.firmware_version || null;
    d.ip_address = p.ip_address || d.ip_address || null;
    d.offline_after_sec = d.offline_after_sec || 20;
    return rows;
  });
}

export async function getDeviceConfig(deviceId) {
  if (db) return plain(await col('configs').findOne({ device_id: deviceId }));
  return (await readFile('configs')).find(x => x.device_id === deviceId) || null;
}
export async function saveDeviceConfig(row) {
  if (db) { await col('configs').updateOne({ device_id: row.device_id }, { $set: row }, { upsert: true }); return; }
  await updateFile('configs', rows => { const i = rows.findIndex(x => x.device_id === row.device_id); if (i >= 0) rows[i] = row; else rows.push(row); return rows; });
}

export async function findReadingByEventId(eventId) {
  if (!eventId) return null;
  if (db) return plain(await col('readings').findOne({ event_id: eventId }));
  return (await readFile('readings')).find(x => x.event_id === eventId) || null;
}
export async function getRecentReadingsForTrend(deviceId, limit = 11) {
  if (db) return (await col('readings').find({ device_id: deviceId, tilt_deg: { $type: 'number' } }).sort({ timestamp: -1 }).limit(limit).toArray()).map(plain).reverse();
  return (await readFile('readings')).filter(x => x.device_id === deviceId && typeof x.tilt_deg === 'number' && Number.isFinite(x.tilt_deg)).slice(-limit);
}
export async function insertReading(r) {
  if (db) {
    await col('readings').insertOne(r);
    return;
  }
  await updateFile('readings', rows => {
    if (r.event_id && rows.some(x => x.event_id === r.event_id)) return rows;
    rows.push(r);
    return rows.slice(-LIMITS.readings);
  });
}
export async function listReadingsSince(deviceId, cutoffIso, limit = 5000) {
  if (db) {
    // Take the newest N records, then reverse for chronological charts. Sorting ascending
    // before limiting would accidentally return stale readings for busy devices.
    return (await col('readings').find({ device_id: deviceId, timestamp: { $gte: cutoffIso } }).sort({ timestamp: -1 }).limit(limit).toArray()).map(plain).reverse();
  }
  return (await readFile('readings')).filter(r => r.device_id === deviceId && new Date(r.timestamp).getTime() >= new Date(cutoffIso).getTime()).sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp)).slice(-limit);
}
export async function listReadings(deviceId, limit = 200) {
  if (db) return (await col('readings').find({ device_id: deviceId }).sort({ timestamp: -1 }).limit(limit).toArray()).map(plain);
  return (await readFile('readings')).filter(r => r.device_id === deviceId).slice(-limit).reverse();
}

export async function appendEvent(event, maxEvents = LIMITS.events) {
  if (db) { await col('events').insertOne(event); return; }
  await updateFile('events', rows => [event, ...rows].slice(0, maxEvents));
}
export async function listEvents(deviceId = null, limit = 1000) {
  if (db) return (await col('events').find(deviceId ? { device_id: deviceId } : {}).sort({ timestamp: -1 }).limit(limit).toArray()).map(plain);
  return (await readFile('events')).filter(e => !deviceId || e.device_id === deviceId).slice(0, limit);
}
export async function appendAudit(audit, maxAudit = LIMITS.audit) {
  if (db) { await col('audit').insertOne(audit); return; }
  await updateFile('audit', rows => [audit, ...rows].slice(0, maxAudit));
}
export async function listAudit(deviceId = null, limit = 1000) {
  if (db) return (await col('audit').find(deviceId ? { 'target.device_id': deviceId } : {}).sort({ timestamp: -1 }).limit(limit).toArray()).map(plain);
  return (await readFile('audit')).filter(a => !deviceId || a.target?.device_id === deviceId).slice(0, limit);
}

export async function findAlertByRule(deviceId, ruleCode, states) {
  if (db) return plain(await col('alerts').findOne({ device_id: deviceId, rule_code: ruleCode, state: { $in: states } }, { sort: { created_at: -1 } }));
  return (await readFile('alerts')).find(a => a.device_id === deviceId && a.rule_code === ruleCode && states.includes(a.state)) || null;
}
export async function saveAlert(alert) {
  if (db) { await col('alerts').updateOne({ id: alert.id }, { $set: alert }, { upsert: true }); return; }
  await updateFile('alerts', rows => { const i = rows.findIndex(x => x.id === alert.id); if (i >= 0) rows[i] = alert; else rows.unshift(alert); return rows.slice(0, LIMITS.alerts); });
}
export async function deleteAlert(id) {
  if (db) { await col('alerts').deleteOne({ id }); return; }
  await updateFile('alerts', rows => rows.filter(x => x.id !== id));
}
export async function insertAlert(alert) {
  if (db) { await col('alerts').insertOne(alert); return; }
  await updateFile('alerts', rows => [alert, ...rows].slice(0, LIMITS.alerts));
}
export async function listAlerts(deviceId = null, includeCandidates = false, limit = 100) {
  const query = { ...(deviceId ? { device_id: deviceId } : {}), ...(!includeCandidates ? { state: { $ne: 'candidate' } } : {}) };
  if (db) return (await col('alerts').find(query).sort({ created_at: -1 }).limit(limit).toArray()).map(plain);
  return (await readFile('alerts')).filter(a => (!deviceId || a.device_id === deviceId) && (includeCandidates || a.state !== 'candidate')).slice(0, limit);
}
export async function updateAlertState(id, nextState, user) {
  const patch = { state: nextState, updated_at: new Date().toISOString(), acknowledged_by: user || 'operator' };
  if (db) {
    const found = await col('alerts').findOneAndUpdate({ id }, { $set: patch }, { returnDocument: 'after' });
    return plain(found);
  }
  let changed = null;
  await updateFile('alerts', rows => {
    const i = rows.findIndex(x => x.id === id);
    if (i >= 0) { changed = { ...rows[i], ...patch }; rows[i] = changed; }
    return rows;
  });
  return changed;
}

export async function migrateLocalJsonToMongo() {
  if (!db) throw new Error('Set MONGODB_URI before migrating local JSON');
  const uniqueBy = { readings: 'event_id', alerts: 'id', devices: 'device_id', events: 'id', configs: 'device_id', audit: 'id' };
  const summary = {};
  for (const name of COLLECTIONS) {
    const rows = await readFile(name);
    const key = uniqueBy[name];
    if (!rows.length) { summary[name] = 0; continue; }
    const ops = rows.filter(row => row && (row[key] != null || (name === 'readings' && row.id != null))).map(row => {
      const value = name === 'readings' ? (row.event_id ?? row.id) : row[key];
      const doc = name === 'readings' ? { ...row, event_id: value } : row;
      return { updateOne: { filter: { [key]: value }, update: { $setOnInsert: doc }, upsert: true } };
    });
    if (ops.length) {
      const result = await col(name).bulkWrite(ops, { ordered: false });
      summary[name] = result.upsertedCount;
    } else summary[name] = 0;
  }
  return summary;
}
