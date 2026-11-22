import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envText = await fs.readFile(path.join(root, '.env'), 'utf8').catch(() => '');
for (const line of envText.split(/\r?\n/)) {
  const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (!match || Object.hasOwn(process.env, match[1])) continue;
  let value = match[2];
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  process.env[match[1]] = value;
}

const base = process.env.SUPABASE_URL?.replace(/\/$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!base || !key) throw new Error('Isi SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY di .env terlebih dahulu.');

async function read(name) {
  try { return JSON.parse(await fs.readFile(path.join(root, 'data', `${name}.json`), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
async function upsert(table, conflict, rows) {
  if (!rows.length) { console.log(`${table}: 0 row(s), skipped`); return; }
  let count = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const response = await fetch(`${base}/rest/v1/${table}?on_conflict=${conflict}`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(batch),
    });
    if (!response.ok) throw new Error(`${table}: HTTP ${response.status} ${await response.text()}`);
    count += batch.length;
  }
  console.log(`${table}: ${count} row(s) upserted`);
}

const [readings, devices, configs, alerts, events, audit] = await Promise.all(
  ['readings', 'devices', 'configs', 'alerts', 'events', 'audit'].map(read),
);
await upsert('strata_readings', 'event_id', readings.map(row => ({
  event_id: row.event_id || row.id,
  device_id: row.device_id,
  timestamp: row.timestamp,
  data: { ...row, event_id: row.event_id || row.id },
})).filter(row => row.event_id && row.device_id && row.timestamp));
await upsert('strata_devices', 'device_id', devices.filter(row => row.device_id).map(row => ({ device_id: row.device_id, data: row })));
await upsert('strata_configs', 'device_id', configs.filter(row => row.device_id).map(row => ({ device_id: row.device_id, data: row })));
await upsert('strata_alerts', 'id', alerts.filter(row => row.id).map(row => ({ id: row.id, device_id: row.device_id, rule_code: row.rule_code || 'UNKNOWN', state: row.state || 'active', created_at: row.created_at || new Date().toISOString(), data: row })));
await upsert('strata_events', 'id', events.filter(row => row.id && row.timestamp).map(row => ({ id: row.id, device_id: row.device_id || null, timestamp: row.timestamp, data: row })));
await upsert('strata_audit', 'id', audit.filter(row => row.id && row.timestamp).map(row => ({ id: row.id, timestamp: row.timestamp, target_device_id: row.target?.device_id || null, data: row })));
console.log('Migration completed. Source JSON files were not modified or deleted.');
