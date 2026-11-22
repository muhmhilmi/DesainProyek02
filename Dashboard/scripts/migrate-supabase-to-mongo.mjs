import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function loadEnv() {
  const content = await fs.readFile(path.join(root, '.env'), 'utf8').catch(() => '');
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}
function clean(doc) {
  const { _id, ...rest } = doc;
  return rest;
}
function isoOrNow(value) {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
async function fetchAllFromSupabase(table, orderField) {
  const base = process.env.SUPABASE_URL?.replace(/\/$/, '');
  const key = process.env.SUPABASE_MIGRATION_KEY;
  if (!base || !key) throw new Error('Isi SUPABASE_URL dan SUPABASE_MIGRATION_KEY (service-role/secret key sementara) pada .env.');
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const params = new URLSearchParams({ select: '*', limit: String(pageSize), offset: String(offset) });
    if (orderField) params.set('order', orderField === 'device_id' ? 'device_id.asc' : `${orderField}.asc,id.asc`);
    const response = await fetch(`${base}/rest/v1/${table}?${params}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
    });
    if (!response.ok) {
      const message = await response.text();
      throw new Error(`Supabase ${table} gagal (HTTP ${response.status}): ${message.slice(0, 300)}`);
    }
    const rows = await response.json();
    all.push(...rows);
    console.log(`[Supabase] ${table}: membaca ${all.length} baris…`);
    if (rows.length < pageSize) break;
  }
  return all;
}
async function upsertMany(collection, rows, keyField) {
  if (!rows.length) return { imported: 0, scanned: 0 };
  const ops = rows.filter(row => row && row[keyField] != null).map(row => ({
    updateOne: { filter: { [keyField]: row[keyField] }, update: { $setOnInsert: clean(row) }, upsert: true },
  }));
  if (!ops.length) return { imported: 0, scanned: rows.length };
  const result = await collection.bulkWrite(ops, { ordered: false });
  return { imported: result.upsertedCount, scanned: rows.length };
}

let client;
try {
  await loadEnv();
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) throw new Error('Isi MONGODB_URI pada .env terlebih dahulu.');
  const mongoDbName = process.env.MONGODB_DB_NAME || 'strata_lews';
  client = new MongoClient(mongoUri, { maxPoolSize: 10, serverSelectionTimeoutMS: 8000, appName: 'STRATA-Supabase-Migration' });
  await client.connect();
  const db = client.db(mongoDbName);

  // Pull every source table before writing; migration is idempotent and does not delete source rows.
  const [devicesRaw, configsRaw, telemetryRaw, alertsRaw, eventsRaw, auditRaw] = await Promise.all([
    fetchAllFromSupabase('devices', 'device_id'),
    fetchAllFromSupabase('device_configs', 'device_id'),
    fetchAllFromSupabase('telemetry_operational', 'timestamp'),
    fetchAllFromSupabase('alerts', 'created_at'),
    fetchAllFromSupabase('events', 'timestamp'),
    fetchAllFromSupabase('audit_logs', 'timestamp'),
  ]);

  const devices = devicesRaw.map(row => {
    const { api_key_hash, updated_at, ...rest } = row;
    return { ...rest, last_seen: row.last_seen ? isoOrNow(row.last_seen) : null, last_received_at: row.last_received_at ? isoOrNow(row.last_received_at) : null, created_at: isoOrNow(row.created_at) };
  });
  const configs = configsRaw.map(row => ({ ...row, updated_at: isoOrNow(row.updated_at) }));
  const readings = telemetryRaw.map(row => ({
    id: row.event_id || row.id,
    event_id: row.event_id || row.id,
    device_id: row.device_id,
    sequence: row.sequence ?? null,
    timestamp: isoOrNow(row.recorded_at || row.timestamp),
    received_at: isoOrNow(row.received_at),
    ingest_latency_ms: row.ingest_latency_ms ?? null,
    message_type: 'telemetry',
    accel_x_mps2: row.accel_x_mps2 ?? null, accel_y_mps2: row.accel_y_mps2 ?? null, accel_z_mps2: row.accel_z_mps2 ?? null,
    gyro_x_dps: row.gyro_x_dps ?? null, gyro_y_dps: row.gyro_y_dps ?? null, gyro_z_dps: row.gyro_z_dps ?? null,
    tilt_deg: row.tilt_deg ?? null, tilt_delta_deg: row.tilt_delta_deg ?? null, tilt_slope_deg_per_min: row.tilt_slope_deg_per_min ?? null,
    vibration_mps2: row.vibration_mps2 ?? null, soil_moisture_raw: row.soil_moisture_raw ?? null, soil_moisture_pct: row.soil_moisture_pct ?? null,
    rain_raw: row.rain_raw ?? null, rain_rate_mm_h: row.rain_rate_mm_h ?? null,
    battery_pct: row.battery_pct ?? null, battery_voltage: row.battery_voltage ?? null, wifi_rssi_dbm: row.wifi_rssi_dbm ?? null,
    buffered_records: row.buffered_records ?? 0, score: row.score ?? null, status: row.status || 'belum_ada_data',
    factors: row.factors || {}, data_quality: row.data_quality || {}, firmware_version: row.raw_payload?.firmware_version || null,
  }));
  const alerts = alertsRaw.map(row => ({ ...row, id: row.id, created_at: isoOrNow(row.created_at), last_seen: isoOrNow(row.last_seen), updated_at: row.updated_at ? isoOrNow(row.updated_at) : null }));
  const events = eventsRaw.map(row => ({ ...row, id: row.id, timestamp: isoOrNow(row.timestamp) }));
  const audit = auditRaw.map(row => ({ ...row, id: row.id, detail: row.metadata || {}, timestamp: isoOrNow(row.timestamp) }));

  await Promise.all([
    db.collection('readings').createIndex({ device_id: 1, timestamp: -1 }),
    db.collection('readings').createIndex({ event_id: 1 }, { unique: true, partialFilterExpression: { event_id: { $type: 'string' } } }),
    db.collection('devices').createIndex({ device_id: 1 }, { unique: true }),
    db.collection('alerts').createIndex({ id: 1 }, { unique: true }),
    db.collection('events').createIndex({ id: 1 }, { unique: true }),
    db.collection('configs').createIndex({ device_id: 1 }, { unique: true }),
    db.collection('audit').createIndex({ id: 1 }, { unique: true }),
  ]);

  const report = {};
  report.devices = await upsertMany(db.collection('devices'), devices, 'device_id');
  report.configs = await upsertMany(db.collection('configs'), configs, 'device_id');
  report.readings = await upsertMany(db.collection('readings'), readings, 'event_id');
  report.alerts = await upsertMany(db.collection('alerts'), alerts, 'id');
  report.events = await upsertMany(db.collection('events'), events, 'id');
  report.audit = await upsertMany(db.collection('audit'), audit, 'id');

  console.log('\nMigrasi Supabase → MongoDB selesai. Data sumber di Supabase tidak dihapus.');
  for (const [name, result] of Object.entries(report)) console.log(`  ${name.padEnd(10)} ${result.imported} baru / ${result.scanned} dibaca`);
  console.log('\nVerifikasi dashboard dan jumlah data di MongoDB sebelum mematikan proyek Supabase.');
} catch (error) {
  console.error('Migrasi Supabase gagal:', error.message);
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
}
