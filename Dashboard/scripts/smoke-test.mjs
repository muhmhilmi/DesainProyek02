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

const base = process.env.API_BASE || 'http://localhost:3001';
const deviceKey = process.env.LEWS_API_KEY || '';
const operatorKey = process.env.STRATA_OPERATOR_KEY || '';
const device = `SMOKE-${Date.now()}`;
const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(deviceKey ? { 'X-Device-Key': deviceKey } : {}), ...extra });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
async function req(urlPath, options = {}) {
  const response = await fetch(`${base}${urlPath}`, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

const health = await req('/api/health');
assert(health.body.ok === true && health.body.version === 'strata-4level-ml-v2', 'health check gagal (versi API tidak sesuai)');

for (let i = 1; i <= 3; i++) {
  const result = await req('/api/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      device_id: device, event_id: `${device}-${i}`, sequence: i,
      timestamp: new Date(Date.now() + i * 1000).toISOString(), firmware_version: '3.2.0-smoke-test',
      accel_x_mps2: 0.1 + i * 0.02, accel_y_mps2: 0.05, accel_z_mps2: 9.75,
      gyro_x_dps: 0, gyro_y_dps: 0, gyro_z_dps: 0, soil_moisture_raw: 1800,
      wifi_rssi_dbm: -52, sensor_temp_c: 25, buffered_records: 0,
    }),
  });
  assert(result.status === 201, `telemetry #${i} gagal: ${JSON.stringify(result.body)}`);
}

const duplicate = await req('/api/telemetry', {
  method: 'POST',
  body: JSON.stringify({ device_id: device, event_id: `${device}-3`, sequence: 3, accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }),
});
assert(duplicate.body.duplicate === true, 'duplicate protection gagal');

const gap = await req('/api/telemetry', {
  method: 'POST',
  body: JSON.stringify({ device_id: device, event_id: `${device}-5`, sequence: 5, timestamp: new Date(Date.now() + 5000).toISOString(), accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }),
});
assert(gap.status === 201 && gap.body.sequence_gap === 1, 'sequence gap detection gagal');

let dashboard = await req(`/api/dashboard?device_id=${encodeURIComponent(device)}&hours=24`);
assert(dashboard.body.telemetryCount === 4, `dashboard tidak membaca telemetry (${dashboard.body.telemetryCount})`);
assert(dashboard.body.latest.sequence === 5, 'latest sequence tidak sesuai');
assert(dashboard.body.latest.sequence_gap_before === 1, 'gap metadata tidak tersimpan');
assert(['normal', 'waspada', 'siaga', 'longsor'].includes(dashboard.body.latest.level), `level 4 kategori tidak tersedia (${dashboard.body.latest.level})`);
assert(Array.isArray(dashboard.body.latest.assessment?.reasons) && dashboard.body.latest.assessment.reasons.length > 0, 'penjelasan status tidak tersedia');
assert(dashboard.body.latest.tilt_rate_deg_per_h !== undefined, 'laju kemiringan tidak tersedia');

// Kotak debris terisi harus langsung menghasilkan status LONGSOR.
const debris = await req('/api/telemetry', {
  method: 'POST',
  body: JSON.stringify({ device_id: device, event_id: `${device}-6`, sequence: 6, timestamp: new Date(Date.now() + 6000).toISOString(), accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8, distance_cm: 3.1, debris_detected: true }),
});
assert(debris.status === 201 && debris.body.level === 'longsor', `deteksi kotak debris gagal (${debris.body.level})`);
assert(dashboard.body.audit !== undefined, 'audit payload tidak tersedia');
const devices = await req('/api/devices');
assert(devices.body.some(item => item.device_id === device), 'device registry tidak ter-update');

// Historical backfill may arrive out of sequence, but must not roll back live state.
const backfillDevice = `BACKFILL-${Date.now()}`;
const liveCurrent = await req('/api/telemetry', {
  method: 'POST',
  body: JSON.stringify({ device_id: backfillDevice, event_id: `${backfillDevice}-10`, sequence: 10, timestamp: new Date().toISOString(), accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }),
});
assert(liveCurrent.status === 201, 'live sample untuk backfill test gagal');
const beforeBackfillDevices = await req('/api/devices');
const beforeBackfillDevice = beforeBackfillDevices.body.find(item => item.device_id === backfillDevice);
const backfill = await req('/api/telemetry/backfill', {
  method: 'POST',
  body: JSON.stringify({ device_id: backfillDevice, event_id: `${backfillDevice}-3`, sequence: 3, timestamp: new Date(Date.now() + 10000).toISOString(), accel_x_mps2: 0.2, accel_y_mps2: 0.1, accel_z_mps2: 9.7 }),
});
assert(backfill.status === 201 && backfill.body.backfill === true, 'historical backfill out-of-order ditolak');
const afterBackfill = await req(`/api/dashboard?device_id=${encodeURIComponent(backfillDevice)}&hours=24`);
const afterBackfillDevices = await req('/api/devices');
const afterBackfillDevice = afterBackfillDevices.body.find(item => item.device_id === backfillDevice);
assert(afterBackfill.body.latest.sequence === 10, 'backfill menimpa latest telemetry');
assert(afterBackfill.body.readings.some(r => r.sequence === 3 && r.backfill), 'backfill hilang dari histori');
assert(afterBackfillDevice.last_sequence === 10, 'backfill mengubah last_sequence live');
assert(afterBackfillDevice.last_seen === beforeBackfillDevice.last_seen, 'backfill mengubah last_seen live');

// Verify that a persistent SSE stream receives the next accepted sample without polling.
const streamDevice = `SSE-${Date.now()}`;
const controller = new AbortController();
const streamTimeout = setTimeout(() => controller.abort(), 5000);
const streamResponse = await fetch(`${base}/api/stream?device_id=${encodeURIComponent(streamDevice)}`, { signal: controller.signal });
assert(streamResponse.ok && streamResponse.headers.get('content-type')?.includes('text/event-stream'), 'SSE stream tidak tersedia');
const reader = streamResponse.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
const first = await reader.read();
buffer += decoder.decode(first.value || new Uint8Array(), { stream: true });
assert(buffer.includes('event: connected'), 'SSE connected frame tidak diterima');
const preview = await req('/api/telemetry/preview', {
  method: 'POST',
  body: JSON.stringify({ device_id: streamDevice, event_id: streamDevice + '-preview', soil_moisture_raw: 2100, sample_age_ms: 25 }),
});
assert(preview.status === 202, 'preview ditolak');
while (!buffer.includes('event: sensor-preview')) {
  const chunk = await reader.read();
  if (chunk.done) break;
  buffer += decoder.decode(chunk.value, { stream: true });
}
assert(buffer.includes(streamDevice + '-preview') && buffer.includes('"sample_age_ms":25'), 'preview tidak dipush ke SSE');
const previewDashboard = await req('/api/dashboard?device_id=' + encodeURIComponent(streamDevice));
assert(previewDashboard.body.latest === null && previewDashboard.body.telemetryCount === 0, 'preview masuk histori');

const pushed = req('/api/telemetry', {
  method: 'POST',
  body: JSON.stringify({ device_id: streamDevice, event_id: `${streamDevice}-1`, sequence: 1, timestamp: new Date().toISOString(), accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }),
});
const framePromise = (async () => {
  while (!buffer.includes('event: telemetry')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  return buffer;
})();
const [, frame] = await Promise.all([pushed, framePromise]);
clearTimeout(streamTimeout);
controller.abort();
assert(frame.includes('event: telemetry') && frame.includes(streamDevice), 'reading tidak dipush ke SSE stream');

if (operatorKey) {
  const login = await req('/api/auth/login', { method: 'POST', body: JSON.stringify({ key: operatorKey }) });
  assert(login.status === 200 && login.body.token, 'operator login gagal');
  const authorization = { Authorization: `Bearer ${login.body.token}` };
  const config = await req('/api/config', {
    method: 'PATCH', headers: authorization,
    body: JSON.stringify({ device_id: device, user: 'smoke-test', config: { alert_persistence_samples: 2 } }),
  });
  assert(config.status === 200, 'operator config authorization gagal');
  const audit = await req('/api/audit', { headers: authorization });
  assert(audit.status === 200 && audit.body.data?.some(row => row.target?.device_id === device), 'audit trail gagal');
}

dashboard = await req(`/api/dashboard?device_id=${encodeURIComponent(device)}&hours=24`);
console.log('STRATA smoke test: PASS');
console.log(`Device: ${device}`);
console.log(`Telemetry records: ${dashboard.body.telemetryCount}`);
console.log('Duplicate protection: PASS');
console.log(`Sequence gap: ${dashboard.body.latest.sequence_gap_before}`);
console.log(`Status terakhir: ${dashboard.body.latest.level} — ${dashboard.body.latest.assessment.summary}`);
console.log(`ML: ${dashboard.body.ml?.available ? `${dashboard.body.ml.model_name} v${dashboard.body.ml.version}` : 'tidak aktif'}`);
console.log('Real-time SSE push: PASS');
console.log('Out-of-order historical backfill isolation: PASS');
