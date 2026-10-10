const base = process.env.API_BASE || 'http://localhost:3001';
const deviceKey = process.env.LEWS_API_KEY || '';
const operatorKey = process.env.STRATA_OPERATOR_KEY || '';
const device = `SMOKE-${Date.now()}`;
const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(deviceKey ? { 'X-Device-Key': deviceKey } : {}), ...extra });
const operatorHeaders = () => ({ 'Content-Type': 'application/json', ...(operatorKey ? { 'X-Operator-Key': operatorKey } : {}) });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
async function req(path, options = {}) {
  const r = await fetch(`${base}${path}`, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

const health = await req('/api/health');
assert(health.body.ok === true && health.body.version === 'level3', 'health/level3 check gagal');

for (let i = 1; i <= 3; i++) {
  const result = await req('/api/telemetry', {
    method: 'POST',
    body: JSON.stringify({
      device_id: device, event_id: `${device}-${i}`, sequence: i,
      timestamp: new Date(Date.now() + i * 1000).toISOString(), firmware_version: '3.0.0-level3-test',
      accel_x_mps2: 0.1 + i * 0.02, accel_y_mps2: 0.05, accel_z_mps2: 9.75,
      gyro_x_dps: 0, gyro_y_dps: 0, gyro_z_dps: 0, soil_moisture_raw: 1800,
      wifi_rssi_dbm: -52, sensor_temp_c: 25, buffered_records: 0,
    }),
  });
  assert(result.status === 201, `telemetry #${i} gagal: ${JSON.stringify(result.body)}`);
}

const duplicate = await req('/api/telemetry', { method: 'POST', body: JSON.stringify({ device_id: device, event_id: `${device}-3`, sequence: 3, accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }) });
assert(duplicate.body.duplicate === true, 'duplicate protection gagal');

const gap = await req('/api/telemetry', { method: 'POST', body: JSON.stringify({ device_id: device, event_id: `${device}-5`, sequence: 5, timestamp: new Date(Date.now() + 5000).toISOString(), accel_x_mps2: 0.1, accel_y_mps2: 0.1, accel_z_mps2: 9.8 }) });
assert(gap.status === 201 && gap.body.sequence_gap === 1, 'sequence gap detection gagal');

const dashboard = await req(`/api/dashboard?device_id=${encodeURIComponent(device)}&hours=24`);
assert(dashboard.body.telemetryCount === 4, 'dashboard tidak membaca telemetry');
assert(dashboard.body.latest.sequence === 5, 'latest sequence tidak sesuai');
assert(dashboard.body.latest.sequence_gap_before === 1, 'gap metadata tidak tersimpan');
assert(dashboard.body.latest.tilt_slope_deg_per_min !== undefined, 'trend field tidak tersedia');
assert(dashboard.body.audit !== undefined, 'audit payload tidak tersedia');

const devices = await req('/api/devices');
assert(devices.body.some(d => d.device_id === device), 'device registry tidak ter-update');

if (operatorKey) {
  const config = await fetch(`${base}/api/config`, { method: 'PATCH', headers: operatorHeaders(), body: JSON.stringify({ device_id: device, user: 'smoke-test', config: { alert_persistence_samples: 2 } }) });
  assert(config.status === 200, 'operator config authorization gagal');
  const audit = await fetch(`${base}/api/audit`, { headers: operatorHeaders() });
  const auditBody = await audit.json();
  assert(audit.status === 200 && auditBody.data?.some(x => x.target?.device_id === device), 'audit trail gagal');
}

console.log('STRATA Level 3 smoke test: PASS');
console.log(`Device: ${device}`);
console.log(`Telemetry: ${dashboard.body.telemetryCount}`);
console.log(`Duplicate: PASS`);
console.log(`Sequence gap: ${dashboard.body.latest.sequence_gap_before}`);
console.log(`Risk: ${dashboard.body.risk.status} (${dashboard.body.risk.score ?? '—'})`);
