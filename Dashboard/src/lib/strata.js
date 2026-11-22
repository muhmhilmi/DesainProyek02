import { LEVELS, LEVEL_KEYS, ACTION_DISCLAIMER, normalizeLevel } from '../../shared/levels.mjs';

export { LEVELS, LEVEL_KEYS, ACTION_DISCLAIMER, normalizeLevel };

export const LEVEL_COLOR = {
  normal: { solid: '#2F7D4F', ink: '#1E5A37', tint: '#E3F0E7', line: '#B9D9C4' },
  waspada: { solid: '#B8901A', ink: '#6E5408', tint: '#F7EFD2', line: '#E6D18B' },
  siaga: { solid: '#D2621C', ink: '#8A3A08', tint: '#FBE6D7', line: '#F0B78F' },
  longsor: { solid: '#B3261E', ink: '#7E140E', tint: '#F8DEDB', line: '#E9A8A2' },
  none: { solid: '#7B8A88', ink: '#4B5958', tint: '#E8ECEA', line: '#D2D9D4' },
};
export const colorFor = level => LEVEL_COLOR[normalizeLevel(level)] || LEVEL_COLOR.none;
export const levelOf = reading => normalizeLevel(reading?.level ?? reading?.assessment?.level ?? reading?.status);
export const ts = r => r?.timestamp || r?.recorded_at;

const finite = v => typeof v === 'number' && Number.isFinite(v);
export const num = (v, digits = 1) => (finite(v) ? v.toLocaleString('id-ID', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—');
export const dateTime = t => (t ? new Date(t).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
export const clock = t => (t ? new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '—');
export const ago = t => {
  if (!t) return 'belum pernah';
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  if (s < 45) return 'baru saja';
  if (s < 3600) return `${Math.round(s / 60)} menit lalu`;
  if (s < 86400) return `${Math.round(s / 3600)} jam lalu`;
  return `${Math.round(s / 86400)} hari lalu`;
};

// Indikator yang ditampilkan & dinilai. Urutan = urutan di strip sensor.
export const METRICS = {
  soil_moisture_pct: { label: 'Kelembapan tanah', unit: '%', digits: 0, help: 'Makin jenuh air, makin lemah ikatan tanah.' },
  tilt_change_deg: { label: 'Perubahan kemiringan', unit: '°', digits: 2, help: 'Selisih sudut terhadap posisi saat alat dipasang.' },
  tilt_rate_deg_per_h: { label: 'Laju kemiringan', unit: '°/jam', digits: 2, help: 'Seberapa cepat kemiringan bertambah (30 menit terakhir).' },
  vibration_rms_g: { label: 'Getaran tanah', unit: 'g', digits: 3, help: 'RMS getaran selama satu jendela pengukuran 5 detik.' },
};

export const DEVICE_STATE = {
  online: { label: 'Online', tone: 'good' },
  degraded: { label: 'Tertunda', tone: 'warn' },
  offline: { label: 'Offline', tone: 'bad' },
  never_connected: { label: 'Belum terhubung', tone: 'muted' },
};

export const EVENT_LABEL = {
  'telemetry.accepted': 'Data sensor diterima',
  'telemetry.duplicate': 'Data ganda ditolak',
  'device.heartbeat': 'Sinyal hidup perangkat',
  'alert.created': 'Peringatan dibuat',
  'alert.acknowledged': 'Peringatan diterima operator',
  'alert.resolved': 'Peringatan diselesaikan',
  'level.changed': 'Status berubah',
  'baseline.auto_set': 'Posisi awal diambil otomatis',
  'baseline.set': 'Posisi awal diatur operator',
  'baseline.cleared': 'Posisi awal dihapus',
  'config.update': 'Pengaturan diubah',
  'device.update': 'Identitas node diubah',
  'ml.reload': 'Model ML dimuat ulang',
};
