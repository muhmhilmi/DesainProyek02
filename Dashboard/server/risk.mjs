// Mesin penilaian status STRATA: aturan ambang (mudah dijelaskan) + model ML,
// menghasilkan 1 dari 4 level beserta alasan yang bisa dibaca petugas BPBD.

import { LEVELS, maxLevel, levelIndex } from '../shared/levels.mjs';

export const DEFAULT_CONFIG = {
  sampling_interval_sec: 15,
  offline_after_sec: 45,
  // Berapa pembacaan berturut-turut sebelum alert waspada/siaga dibuat.
  // Status LONGSOR tidak menunggu (langsung).
  alert_persistence_samples: 2,
  // Ambang awal prototipe. WAJIB divalidasi/disesuaikan dengan kondisi lereng setempat.
  thresholds: {
    soil_moisture_pct: { waspada: 60, siaga: 75 },
    tilt_change_deg: { waspada: 1, siaga: 2, longsor: 5 },
    tilt_rate_deg_per_h: { waspada: 0.5, siaga: 1.5 },
    vibration_rms_g: { waspada: 0.02, siaga: 0.05 },
  },
  // HC-SR04 di kotak debris hilir: jarak <= nilai ini berarti kotak terisi material longsoran.
  debris: { distance_cm: 5 },
  // Nilai default sensor kelembapan kapasitif ESP32 (12-bit). Kalibrasi ulang di lokasi.
  soil_calibration: { enabled: true, dry_raw: 3400, wet_raw: 1300, source: 'default' },
  // hybrid: ML boleh menaikkan status (maks. Siaga); advisory: ML hanya ditampilkan.
  ml: { enabled: true, mode: 'hybrid', min_confidence: 0.6 },
  tilt_baseline: null,
  trend_window_min: 30,
};

const finite = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const G = 9.80665;

export function mergeConfig(stored = {}) {
  const base = DEFAULT_CONFIG;
  return {
    ...base,
    ...stored,
    thresholds: Object.fromEntries(Object.entries(base.thresholds).map(([key, value]) => [key, { ...value, ...(stored.thresholds?.[key] || {}) }])),
    debris: { ...base.debris, ...(stored.debris || {}) },
    soil_calibration: { ...base.soil_calibration, ...(stored.soil_calibration || {}) },
    ml: { ...base.ml, ...(stored.ml || {}) },
    tilt_baseline: stored.tilt_baseline ?? null,
  };
}

// ---------------------------------------------------------------------------
// Turunan fisik dari data mentah
// ---------------------------------------------------------------------------
export function soilPercent(raw, cal) {
  if (!finite(raw) || !cal?.enabled || !finite(cal.dry_raw) || !finite(cal.wet_raw) || cal.dry_raw === cal.wet_raw) return null;
  return clamp(((cal.dry_raw - raw) / (cal.dry_raw - cal.wet_raw)) * 100, 0, 100);
}

export function absoluteTilt(ax, ay, az) {
  if (![ax, ay, az].every(finite)) return null;
  const mag = Math.hypot(ax, ay, az);
  if (mag < 1e-6) return null;
  return Math.acos(clamp(Math.abs(az) / mag, -1, 1)) * 180 / Math.PI;
}

// Sudut antara vektor gravitasi saat ini dan vektor gravitasi saat pemasangan.
// Tidak bergantung pada orientasi pemasangan sensor (sensor tidak harus rata).
export function tiltChange(ax, ay, az, baseline) {
  if (![ax, ay, az].every(finite) || !baseline || ![baseline.x, baseline.y, baseline.z].every(finite)) return null;
  const a = Math.hypot(ax, ay, az), b = Math.hypot(baseline.x, baseline.y, baseline.z);
  if (a < 1e-6 || b < 1e-6) return null;
  const cos = (ax * baseline.x + ay * baseline.y + az * baseline.z) / (a * b);
  return Math.acos(clamp(cos, -1, 1)) * 180 / Math.PI;
}

// Regresi linear perubahan kemiringan terhadap waktu (derajat/jam). Hanya
// kenaikan yang dihitung: kemiringan yang kembali ke posisi awal bukan bahaya.
export function tiltRate(points) {
  const pts = points.filter(p => finite(p.t) && finite(p.v));
  if (pts.length < 3) return null;
  const spanMin = (pts.at(-1).t - pts[0].t) / 60000;
  if (spanMin < 2) return null;
  const n = pts.length;
  const mt = pts.reduce((s, p) => s + p.t, 0) / n;
  const mv = pts.reduce((s, p) => s + p.v, 0) / n;
  let num = 0, den = 0;
  for (const p of pts) { num += (p.t - mt) * (p.v - mv); den += (p.t - mt) ** 2; }
  if (den === 0) return null;
  return Math.max(0, (num / den) * 3600000);
}

export function legacyVibrationG(ax, ay, az) {
  if (![ax, ay, az].every(finite)) return null;
  return Math.abs(Math.hypot(ax, ay, az) - G) / G;
}

// ---------------------------------------------------------------------------
// Aturan per indikator
// ---------------------------------------------------------------------------
const fmt = (v, d = 1) => finite(v) ? v.toFixed(d).replace('.', ',') : '—';
const ft = v => String(v).replace('.', ',');

const FACTOR_META = {
  soil_moisture_pct: { label: 'Kelembapan tanah', unit: '%', digits: 0 },
  tilt_change_deg: { label: 'Perubahan kemiringan', unit: '°', digits: 2 },
  tilt_rate_deg_per_h: { label: 'Laju kemiringan', unit: '°/jam', digits: 2 },
  vibration_rms_g: { label: 'Getaran tanah', unit: 'g', digits: 3 },
  debris: { label: 'Kotak debris hilir', unit: 'cm', digits: 1 },
};
export const factorMeta = FACTOR_META;

function levelFor(value, t) {
  if (!finite(value)) return null;
  if (finite(t.longsor) && value >= t.longsor) return 'longsor';
  if (value >= t.siaga) return 'siaga';
  if (value >= t.waspada) return 'waspada';
  return 'normal';
}

const TEXT = {
  soil_moisture_pct: {
    normal: (v, t) => `Kelembapan tanah ${fmt(v, 0)}% masih di bawah ambang waspada (${ft(t.waspada)}%).`,
    waspada: (v, t) => `Kelembapan tanah ${fmt(v, 0)}% melewati ambang waspada (${ft(t.waspada)}%): tanah mulai jenuh air.`,
    siaga: (v, t) => `Kelembapan tanah ${fmt(v, 0)}% melewati ambang siaga (${ft(t.siaga)}%): tanah mendekati jenuh sehingga daya ikat tanah melemah.`,
  },
  tilt_change_deg: {
    normal: (v, t) => `Kemiringan berubah ${fmt(v, 2)}° dari posisi pemasangan, masih dalam batas wajar (< ${ft(t.waspada)}°).`,
    waspada: (v, t) => `Kemiringan berubah ${fmt(v, 2)}° (≥ ${ft(t.waspada)}°): ada pergerakan kecil pada lereng.`,
    siaga: (v, t) => `Kemiringan berubah ${fmt(v, 2)}° (≥ ${ft(t.siaga)}°): pergerakan lereng signifikan.`,
    longsor: (v, t) => `Kemiringan berubah ${fmt(v, 2)}° (≥ ${ft(t.longsor)}°): pergerakan massa tanah besar.`,
  },
  tilt_rate_deg_per_h: {
    normal: (v, t) => `Laju perubahan kemiringan ${fmt(v, 2)}°/jam, tidak menunjukkan pergerakan aktif (< ${ft(t.waspada)}°/jam).`,
    waspada: (v, t) => `Kemiringan bertambah ${fmt(v, 2)}°/jam (≥ ${ft(t.waspada)}°/jam): lereng sedang bergerak perlahan.`,
    siaga: (v, t) => `Kemiringan bertambah cepat, ${fmt(v, 2)}°/jam (≥ ${ft(t.siaga)}°/jam): pergerakan aktif yang dapat berkembang menjadi longsor.`,
  },
  vibration_rms_g: {
    normal: (v, t) => `Getaran tanah ${fmt(v, 3)} g, normal (< ${ft(t.waspada)} g).`,
    waspada: (v, t) => `Getaran tanah ${fmt(v, 3)} g melewati ambang waspada (${ft(t.waspada)} g).`,
    siaga: (v, t) => `Getaran tanah ${fmt(v, 3)} g melewati ambang siaga (${ft(t.siaga)} g): ada guncangan/retakan aktif.`,
  },
};

const MOVEMENT = ['tilt_change_deg', 'tilt_rate_deg_per_h', 'vibration_rms_g'];

export function evaluateRules(f, config) {
  const th = config.thresholds;
  const factors = [];
  const warnings = [];

  for (const key of ['soil_moisture_pct', 'tilt_change_deg', 'tilt_rate_deg_per_h', 'vibration_rms_g']) {
    const meta = FACTOR_META[key];
    const value = f[key];
    const level = levelFor(value, th[key]);
    factors.push({
      key, label: meta.label, unit: meta.unit, value: finite(value) ? Number(value.toFixed(4)) : null,
      level, thresholds: th[key],
      text: level ? TEXT[key][level](value, th[key]) : `${meta.label}: data belum tersedia.`,
    });
  }

  // Kotak debris (HC-SR04): konfirmasi fisik longsor.
  const debrisLevel = f.debris_detected === true ? 'longsor' : f.debris_detected === false ? 'normal' : null;
  factors.push({
    key: 'debris', label: FACTOR_META.debris.label, unit: 'cm', value: finite(f.distance_cm) ? Number(f.distance_cm.toFixed(2)) : null,
    level: debrisLevel, thresholds: { longsor: config.debris.distance_cm },
    text: debrisLevel === 'longsor'
      ? `Material longsoran terdeteksi di kotak hilir${finite(f.distance_cm) ? ` (jarak ${fmt(f.distance_cm, 1)} cm ≤ ${ft(config.debris.distance_cm)} cm)` : ''}: longsor telah terjadi.`
      : debrisLevel === 'normal'
        ? `Kotak debris hilir kosong${finite(f.distance_cm) ? ` (jarak ${fmt(f.distance_cm, 1)} cm)` : ''}: belum ada material longsoran yang turun.`
        : 'Kotak debris hilir: data sensor ultrasonik belum tersedia.',
  });

  if (f.mpu_valid === false) warnings.push('Sensor MPU (kemiringan & getaran) gagal dibaca; penilaian pergerakan tidak lengkap. Periksa kabel I2C.');
  if (f.soil_source === 'uncalibrated') warnings.push('Kelembapan tanah belum terkalibrasi; indikator tanah tidak dinilai.');
  if (f.soil_source === 'default') warnings.push('Kelembapan tanah memakai kalibrasi default; lakukan kalibrasi kering/basah di lokasi.');
  if (f.baseline_source === 'auto') warnings.push('Posisi awal kemiringan diambil otomatis dari pembacaan pertama; atur ulang setelah alat terpasang stabil.');
  if (f.vibration_source === 'instantaneous') warnings.push('Firmware lama: getaran dihitung dari 1 sampel sesaat, bukan RMS window.');
  if (f.distance_cm == null && f.debris_detected == null) warnings.push('Sensor ultrasonik kotak debris tidak mengirim data (tidak ada echo).');

  const by = Object.fromEntries(factors.map(x => [x.key, x]));
  const available = factors.filter(x => x.level != null && x.key !== 'debris');
  const drivers = [];
  let level = null;
  let source = 'rule';

  if (debrisLevel === 'longsor') {
    level = 'longsor'; source = 'debris';
    drivers.push(by.debris.text);
  } else if (available.length || debrisLevel) {
    const strongTilt = by.tilt_change_deg.level === 'longsor';
    const otherSevere = factors.some(x => x.key !== 'tilt_change_deg' && x.key !== 'debris' && levelIndex(x.level) >= 2);
    if (strongTilt && otherSevere) {
      level = 'longsor';
      drivers.push(by.tilt_change_deg.text);
      factors.filter(x => x.key !== 'tilt_change_deg' && x.key !== 'debris' && levelIndex(x.level) >= 2).forEach(x => drivers.push(x.text));
      drivers.push('Pergerakan besar terjadi bersamaan dengan indikator kritis lain.');
    } else {
      // Satu indikator saja paling tinggi menghasilkan Siaga; Longsor perlu konfirmasi.
      level = maxLevel(...available.map(x => (x.level === 'longsor' ? 'siaga' : x.level)), debrisLevel) || 'normal';
      factors.filter(x => x.key !== 'debris' && levelIndex(x.level) >= 1).sort((a, b) => levelIndex(b.level) - levelIndex(a.level)).forEach(x => drivers.push(x.text));
      if (strongTilt) drivers.push('Pergerakan besar belum dikonfirmasi indikator lain atau kotak debris; status ditahan di Siaga.');
      // Tanah jenuh + ada pergerakan = kombinasi paling berbahaya.
      const wetSoil = levelIndex(by.soil_moisture_pct.level) >= 1;
      const moving = MOVEMENT.some(k => levelIndex(by[k].level) >= 1);
      if (level === 'waspada' && wetSoil && moving) {
        level = 'siaga';
        drivers.push('Kombinasi tanah jenuh air dan pergerakan lereng menaikkan status menjadi Siaga.');
      }
    }
  }
  return { level, source, factors, drivers, warnings };
}

// ---------------------------------------------------------------------------
// Gabungan aturan + ML, dan kalimat penjelasan
// ---------------------------------------------------------------------------
const pct = v => `${Math.round(v * 100)}%`;

export function buildAssessment(features, config, ml) {
  const rule = evaluateRules(features, config);
  const reasons = [...rule.drivers];
  let level = rule.level;
  let source = rule.source;
  let mlNote = null;
  let mlSummary = null;

  const mlUsable = config.ml?.enabled !== false && ml?.level && ml.confidence >= (config.ml?.min_confidence ?? 0.6);
  if (ml?.level) {
    const top = (ml.contributions || []).filter(c => c.impact > 0).slice(0, 2).map(c => c.label.toLowerCase());
    const basis = top.length ? `, terutama dipengaruhi ${top.join(' dan ')}` : '';
    mlNote = `Model ML memprediksi ${LEVELS[ml.level].label} (keyakinan ${pct(ml.confidence)})${basis}.`;
    if (ml.synthetic) {
      mlNote += ' Model sintetis hanya ditampilkan sebagai pendamping.';
    } else if (mlUsable && config.ml?.mode === 'hybrid' && source !== 'debris') {
      // ML boleh menaikkan status paling tinggi ke Siaga; Longsor butuh konfirmasi fisik/aturan.
      const mlCapped = ml.level === 'longsor' ? 'siaga' : ml.level;
      if (levelIndex(mlCapped) > levelIndex(level)) {
        level = mlCapped;
        source = 'ml';
        reasons.unshift(`${mlNote} Pola gabungan sensor menyerupai kondisi ${LEVELS[mlCapped].label.toLowerCase()} walau belum ada indikator tunggal yang melewati ambang.`);
        mlSummary = `Pola gabungan sensor menyerupai kondisi ${LEVELS[mlCapped].label} menurut model ML (keyakinan ${pct(ml.confidence)}).`;
        mlNote = null;
      } else if (levelIndex(ml.level) < levelIndex(level)) {
        mlNote += ' Status tetap mengikuti aturan ambang yang lebih konservatif.';
      } else if (ml.level === level) {
        mlNote += ' Sejalan dengan penilaian aturan ambang.';
        source = source === 'rule' ? 'rule+ml' : source;
      }
    }
  } else if (ml?.reason) {
    mlNote = `Model ML tidak dijalankan: ${ml.reason}.`;
  }

  if (level == null) {
    return {
      level: null, level_index: -1, source: 'none',
      headline: 'Menunggu data sensor',
      summary: 'Belum ada indikator yang dapat dinilai dari pembacaan ini.',
      reasons: [], factors: rule.factors, warnings: rule.warnings, rule_level: null, ml: ml || null, ml_note: mlNote,
    };
  }

  if (level === 'normal' && !reasons.length) {
    reasons.push(...rule.factors.filter(x => x.level === 'normal').map(x => x.text));
  }
  const meta = LEVELS[level];
  const assessed = rule.factors.filter(x => x.level != null && x.key !== 'debris').length;
  const summary = level !== 'normal'
    ? (mlSummary || reasons[0])
    : assessed === 0
      ? 'Kotak debris kosong, tetapi indikator kelembapan dan pergerakan belum dapat dinilai.'
      : `Semua ${assessed} indikator yang tersedia berada di bawah ambang waspada.`;

  return {
    level,
    level_index: meta.index,
    source,
    headline: `${meta.label.toUpperCase()}: ${meta.short}`,
    summary,
    reasons,
    factors: rule.factors,
    warnings: rule.warnings,
    rule_level: rule.level,
    ml: ml || null,
    ml_note: mlNote,
  };
}
