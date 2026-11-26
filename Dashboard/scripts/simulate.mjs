// Simulator telemetry STRATA: mengirim data seperti ESP32 untuk menguji
// dashboard, rule engine, dan ML tanpa perangkat keras.
//
//   node scripts/simulate.mjs                      # skenario lengkap normal -> longsor
//   node scripts/simulate.mjs --scenario siaga     # satu skenario saja
//   node scripts/simulate.mjs --preview --device LEWS-SIM-FAST
//   node scripts/simulate.mjs --live               # kirim real-time tiap 5 detik
//   node scripts/simulate.mjs --device LEWS-SIM-02 --scenario waspada
//
// Skenario: normal | waspada | siaga | longsor | full
// Gunakan device ID khusus simulasi agar tidak bercampur dengan data alat asli.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envText = await fs.readFile(path.join(root, '.env'), 'utf8').catch(() => '');
for (const line of envText.split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !Object.hasOwn(process.env, m[1])) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, arg, i, all) => {
  if (arg.startsWith('--')) acc.push([arg.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const base = process.env.API_BASE || 'http://localhost:3001';
const deviceId = String(args.device || 'LEWS-SIM-01');
const scenario = String(args.scenario || 'full');
const preview = args.preview === true;
const live = args.live === true || preview;
// Mode backfill memakai jarak 60 dtk agar laju kemiringan realistis; mode live 5 dtk seperti firmware.
const INTERVAL_SEC = Number(args.interval || (live ? 5 : 60));
const G = 9.80665;

// Tiap fase: jumlah sampel dan kondisi target (diinterpolasi dari fase sebelumnya).
const PHASES = {
  normal: [{ n: 20, soil: 40, tilt: 0.1, vib: 0.004, debris: false }],
  waspada: [{ n: 8, soil: 42, tilt: 0.1, vib: 0.004 }, { n: 16, soil: 66, tilt: 0.3, vib: 0.008, debris: false }],
  siaga: [{ n: 8, soil: 60, tilt: 0.2, vib: 0.006 }, { n: 20, soil: 80, tilt: 1.6, vib: 0.03, debris: false }],
  longsor: [{ n: 8, soil: 80, tilt: 1.6, vib: 0.03 }, { n: 10, soil: 90, tilt: 6.5, vib: 0.09 }, { n: 4, soil: 92, tilt: 7.5, vib: 0.12, debris: true }],
};
PHASES.full = [
  { n: 15, soil: 38, tilt: 0.1, vib: 0.004, debris: false },
  { n: 15, soil: 66, tilt: 0.3, vib: 0.008, debris: false },
  { n: 20, soil: 80, tilt: 1.6, vib: 0.03, debris: false },
  { n: 10, soil: 90, tilt: 6.5, vib: 0.09, debris: false },
  { n: 4, soil: 92, tilt: 7.5, vib: 0.12, debris: true },
];
if (!PHASES[scenario]) { console.error(`Skenario tidak dikenal: ${scenario}`); process.exit(1); }

const jitter = (v, r) => v + (Math.random() * 2 - 1) * r;
const lerp = (a, b, t) => a + (b - a) * t;
// Baseline: sensor terpasang sedikit miring (realistis), lalu diputar sebesar "tilt".
function gravity(tiltDeg) {
  const mount = 4 * Math.PI / 180;
  const t = mount + tiltDeg * Math.PI / 180;
  return { x: G * Math.sin(t) * 0.8, y: G * Math.sin(t) * 0.6, z: G * Math.cos(t) };
}
const soilRaw = pct => Math.round(3400 - (pct / 100) * (3400 - 1300));

const samples = [];
let prev = { ...PHASES[scenario][0] };
for (const phase of PHASES[scenario]) {
  for (let i = 1; i <= phase.n; i++) {
    const t = i / phase.n;
    samples.push({
      soil: lerp(prev.soil, phase.soil, t), tilt: lerp(prev.tilt, phase.tilt, t), vib: lerp(prev.vib, phase.vib, t),
      debris: phase.debris === true && i > phase.n / 2,
    });
  }
  prev = phase;
}

const headers = { 'Content-Type': 'application/json', ...(process.env.LEWS_API_KEY ? { 'X-Device-Key': process.env.LEWS_API_KEY } : {}) };
const seqStart = Math.floor(Date.now() / 1000);
const startTs = Date.now() - (live ? 0 : samples.length * INTERVAL_SEC * 1000);
console.log(`Mengirim ${samples.length} sampel skenario "${scenario}" ke ${base} sebagai ${deviceId}${live ? ' (live)' : ''}`);

for (let i = 0; i < samples.length; i++) {
  const s = samples[i];
  const g = gravity(Math.max(0, jitter(s.tilt, 0.01)));
  const rms = Math.max(0.0005, jitter(s.vib, s.vib * 0.15));
  const distance = s.debris ? jitter(3, 0.5) : jitter(18, 0.3);
  const ts = live ? new Date() : new Date(startTs + i * INTERVAL_SEC * 1000);
  const body = {
    event_id: `${deviceId}-${seqStart + i}`, sequence: seqStart + i, device_id: deviceId,
    timestamp: ts.toISOString().replace(/\.\d{3}Z$/, 'Z'), message_type: 'telemetry', firmware_version: '4.0.0-sim',
    trigger: s.debris && !samples[i - 1]?.debris ? 'debris' : 'interval',
    soil_moisture_raw: soilRaw(Math.min(100, Math.max(0, jitter(s.soil, 1.2)))),
    distance_cm: Number(distance.toFixed(2)), distance_min_cm: Number((distance - 0.2).toFixed(2)), debris_detected: s.debris,
    mpu_valid: true,
    accel_x_mps2: Number(g.x.toFixed(5)), accel_y_mps2: Number(g.y.toFixed(5)), accel_z_mps2: Number(g.z.toFixed(5)),
    gyro_x_dps: jitter(0, 0.3), gyro_y_dps: jitter(0, 0.3), gyro_z_dps: jitter(0, 0.3),
    vibration_rms_g: Number(rms.toFixed(5)), vibration_p2p_g: Number((rms * jitter(4, 0.4)).toFixed(5)),
    window_samples: 300, sensor_temp_c: jitter(27, 0.5), wifi_rssi_dbm: Math.round(jitter(-58, 4)), buffered_records: 0,
  };
  if (preview) {
    const res = await fetch(base + '/api/telemetry/preview', {
      method: 'POST', headers, body: JSON.stringify({ ...body, event_id: body.event_id + '-preview', sample_age_ms: 0 }),
    });
    if (!res.ok) throw new Error('Preview HTTP ' + res.status + ': ' + await res.text());
    if (i % 10 !== 0 && !(s.debris && !samples[i - 1]?.debris)) {
      await new Promise(resolve => setTimeout(resolve, 500));
      continue;
    }
  }
  const res = await fetch(`${base}/api/telemetry`, { method: 'POST', headers, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(`#${i + 1} HTTP ${res.status}`, out); process.exit(1); }
  console.log(`#${String(i + 1).padStart(2)} soil=${s.soil.toFixed(0).padStart(3)}% tilt=${s.tilt.toFixed(2)}° vib=${rms.toFixed(3)}g debris=${s.debris ? 'YA ' : 'tdk'} -> ${String(out.level).toUpperCase().padEnd(8)} (ML: ${out.ml_level ?? '-'})`);
  if (live) await new Promise(r => setTimeout(r, preview ? 500 : INTERVAL_SEC * 1000));
}
console.log(`Selesai. Buka dashboard dan pilih node ${deviceId}.`);
