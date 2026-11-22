// Definisi tunggal 4 level status STRATA. Dipakai backend (server/) dan
// dashboard (src/) agar label, urutan, dan saran tindakan selalu konsisten.
// Urutan mengikuti konvensi BNPB: Normal < Waspada < Siaga < Longsor.

export const LEVEL_KEYS = ['normal', 'waspada', 'siaga', 'longsor'];

export const LEVELS = {
  normal: {
    key: 'normal',
    index: 0,
    label: 'Normal',
    short: 'Lereng stabil',
    meaning: 'Semua indikator berada di bawah ambang. Tidak ada tanda pergerakan tanah yang berarti.',
    actions: [
      'Lanjutkan pemantauan rutin dari dashboard.',
      'Pastikan perangkat tetap online dan baterai/daya mencukupi.',
    ],
  },
  waspada: {
    key: 'waspada',
    index: 1,
    label: 'Waspada',
    short: 'Indikator mulai meningkat',
    meaning: 'Minimal satu indikator melewati ambang awal, misalnya tanah mulai jenuh atau ada pergerakan kecil.',
    actions: [
      'Tingkatkan frekuensi pemantauan dashboard.',
      'Lakukan pengecekan lapangan: retakan baru, rembesan air, pohon/tiang miring.',
      'Informasikan perangkat desa/kelurahan di sekitar lokasi.',
    ],
  },
  siaga: {
    key: 'siaga',
    index: 2,
    label: 'Siaga',
    short: 'Lereng berpotensi tidak stabil',
    meaning: 'Indikator kuat atau kombinasi beberapa indikator menunjukkan lereng berpotensi bergerak dalam waktu dekat.',
    actions: [
      'Siapkan jalur dan titik kumpul evakuasi.',
      'Sampaikan peringatan dini kepada warga di zona rawan.',
      'Koordinasikan tim reaksi cepat dan pantau perubahan setiap pembacaan.',
    ],
  },
  longsor: {
    key: 'longsor',
    index: 3,
    label: 'Longsor',
    short: 'Longsor terdeteksi / sangat kritis',
    meaning: 'Material longsoran terdeteksi di kotak hilir, atau terjadi pergerakan besar bersamaan dengan kondisi kritis lain.',
    actions: [
      'Lakukan evakuasi warga di zona terdampak segera.',
      'Aktifkan prosedur tanggap darurat dan laporkan ke pimpinan BPBD.',
      'Tutup akses jalan di bawah lereng sampai kondisi dinyatakan aman.',
    ],
  },
};

export const ACTION_DISCLAIMER = 'Saran tindakan bersifat umum; sesuaikan dengan SOP dan rencana kontinjensi BPBD setempat.';

// Pemetaan status lama (versi risk index angka) agar data historis tetap terbaca.
const LEGACY = { aman: 'normal', awas: 'longsor', normal: 'normal', waspada: 'waspada', siaga: 'siaga', longsor: 'longsor' };

export function normalizeLevel(value) {
  if (value == null) return null;
  if (typeof value === 'number') return LEVEL_KEYS[Math.max(0, Math.min(3, Math.round(value)))] || null;
  return LEGACY[String(value).toLowerCase()] || null;
}

export const levelIndex = key => LEVELS[normalizeLevel(key)]?.index ?? -1;
export const maxLevel = (...keys) => keys.map(normalizeLevel).filter(Boolean)
  .reduce((best, key) => (best == null || LEVELS[key].index > LEVELS[best].index ? key : best), null);
