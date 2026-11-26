# STRATA LEWS — Sistem Peringatan Dini Longsor

ESP32 mengirim data sensor → Node.js API menilai status (aturan ambang + machine learning) → dashboard BPBD menampilkan **status, alasannya, dan tindakan yang disarankan** secara real-time.

## Empat status

Urutan mengikuti konvensi BNPB: **Normal → Waspada → Siaga → Longsor**.

| Status | Kapan muncul |
|---|---|
| **Normal** | Semua indikator di bawah ambang waspada. |
| **Waspada** | Minimal satu indikator melewati ambang waspada (tanah mulai jenuh, ada pergerakan kecil), atau model ML melihat pola waspada. |
| **Siaga** | Satu indikator melewati ambang siaga, **atau** tanah jenuh + ada pergerakan secara bersamaan, atau model ML melihat pola siaga. |
| **Longsor** | Kotak debris di hilir terisi material (HC-SR04), **atau** perubahan kemiringan ≥ ambang longsor bersamaan dengan indikator lain di level siaga. |

Setiap pembacaan menyimpan `assessment.reasons` (kalimat penjelasan), `assessment.factors` (nilai & level tiap indikator), saran tindakan, dan prediksi ML beserta faktor yang paling berpengaruh. Semuanya ditampilkan di dashboard pada bagian **"Mengapa …?"**.

Prinsip keselamatan yang dipakai:
- Satu sensor saja tidak bisa menghasilkan Longsor; perlu konfirmasi kotak debris atau kombinasi indikator.
- ML (mode *hybrid*) boleh **menaikkan** status, maksimal sampai Siaga, dan hanya jika keyakinannya ≥ 60%. ML tidak pernah menurunkan status dari aturan ambang.
- Mode *advisory* (pendamping) bisa dipilih di dashboard agar ML hanya ditampilkan.

## Arsitektur

```text
ESP32 (MPU6500 20 Hz, soil moisture, HC-SR04 kotak debris)
   ├─ tiap 5 dtk / event debris: LIVE POST /api/telemetry (prioritas tertinggi)
   └─ antrean LittleFS: HISTORICAL POST /api/telemetry/backfill (prioritas rendah)
   ▼
Node.js API (server/)
   ├─ index.mjs   validasi, dedup, pemisahan live/backfill, alert, SSE
   ├─ risk.mjs    fitur fisik (kemiringan relatif, laju, getaran) + aturan 4 level + kalimat penjelasan
   ├─ ml.mjs      inferensi Random Forest dari server/ml/model.json (+ kontribusi fitur)
   └─ storage.mjs Supabase PostgreSQL (atau JSON lokal untuk pengembangan)
   │  SSE
   ▼
Dashboard React (src/)  ←  shared/levels.mjs (definisi level dipakai server & dashboard)
```

Fitur yang dihitung backend dari data ESP32:

| Fitur | Sumber |
|---|---|
| `soil_moisture_pct` | ADC tanah dikonversi dengan kalibrasi kering/basah (bisa diatur dari dashboard) |
| `tilt_change_deg` | Sudut antara vektor gravitasi sekarang dan **posisi awal pemasangan**, jadi sensor tidak harus dipasang rata |
| `tilt_rate_deg_per_h` | Regresi linear perubahan kemiringan selama 30 menit terakhir |
| `vibration_rms_g`, `vibration_p2p_g` | Dihitung firmware dari sekitar 100 sampel MPU per jendela 5 detik |
| `debris_detected` | HC-SR04 ≤ 5 cm selama 3 pembacaan berturut-turut (dikonfirmasi di firmware) |

## Menjalankan

Butuh Node.js 20+.

```bash
npm install
cp .env.example .env      # isi SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, LEWS_API_KEY, STRATA_OPERATOR_KEY
npm run server            # terminal 1, API di port 3001
npm run dev               # terminal 2, dashboard di http://localhost:5173
```

Tidak ada perubahan skema Supabase: field baru tersimpan di kolom JSONB `data`. Data lama (versi risk index angka) tetap terbaca; statusnya ditampilkan sebagai "Menunggu" karena belum punya penilaian 4 level.

### Uji respons dan jalur lokal

1. Untuk pengujian tanpa WAN, jalankan API di laptop yang terhubung ke LAN ESP32. Setel
   STRATA_STORAGE=json-local di .env sebelum memulai API. Mode ini memakai file data lokal.
   Saat Supabase dipilih, telemetri yang dinilai, histori dan peringatan tetap bergantung pada Supabase.
2. Sketsa 4.2 mengirim pembacaan langsung setiap 500 ms ke POST /api/telemetry/preview.
   Dashboard menampilkannya di panel **Pembacaan langsung**. Data ini tidak masuk histori atau ML.
   Telemetri yang dinilai, peringatan dan backfill memakai jalur yang sudah ada.
3. Jalankan `node scripts/simulate.mjs --preview --device LEWS-SIM-FAST` dari Dashboard untuk uji tanpa ESP32.
   Pilih LEWS-SIM-FAST di dashboard. Untuk uji fisik, rekam perubahan sensor dan tampilan dashboard
   dengan kamera yang sama. Catat waktu perubahan, waktu tampilan, dan event_id pada uji perangkat lunak.
   Usia sampel dan waktu proses API di panel adalah dua bagian dari latensi total.
4. Uji putus WAN dengan LAN tetap aktif. Lalu uji putus Wi-Fi ESP32 dan sambungkan kembali.
   Periksa pembacaan menjadi kedaluwarsa, histori dipulihkan, dan status live tetap konsisten.

### Mencoba tanpa alat (simulator)

```bash
npm run simulate                                   # skenario lengkap normal → longsor, node LEWS-SIM-01
node scripts/simulate.mjs --scenario siaga --device LEWS-SIM-02
node scripts/simulate.mjs --live                   # kirim real-time tiap 5 detik
npm run smoke-test                                 # uji otomatis API (menulis data uji)
```

Gunakan device ID khusus simulasi agar tidak tercampur dengan data alat asli.

## Firmware ESP32 (`firmware_esp32_telemetry.ino`, versi 4.2.0)

Isi `WIFI_SSID`, `WIFI_PASSWORD`, `BACKEND_HOST` (IPv4 komputer server), dan `DEVICE_API_KEY` (= `LEWS_API_KEY`). Firmware menggunakan interval telemetry 5 detik; event debris tetap dikirim segera. Perubahan utama:
- MPU dibaca 20 Hz; payload membawa rata-rata akselerasi jendela + `vibration_rms_g`, `vibration_p2p_g`, `window_samples`.
- HC-SR04 sebagai detektor kotak debris: buzzer hanya berbunyi setelah 3 pembacaan berturut-turut (±1,5 dtk) dan telemetry langsung dikirim (`trigger: "debris"`).
- Sensor hujan dihapus seluruhnya.
- **Live lane:** sampel terbaru dikirim langsung ke `/api/telemetry`, tidak menunggu antrean lama.
- **Backfill lane:** data lama di LittleFS dikirim ke `/api/telemetry/backfill`; endpoint ini menyimpan histori tanpa mengubah `last_sequence`, `last_seen`, status lereng, atau memicu alarm live.
- Jika pengiriman live gagal/timeout, sampel disimpan ke LittleFS. Sequence disimpan ke Preferences sebelum request agar tidak digunakan ulang setelah restart.
- Pengiriman backfill hanya berjalan ketika loop tidak sedang membuat sampel live, dengan timeout lebih pendek agar tidak terlalu menghambat pengiriman terbaru.

## Setelah alat dipasang di lokasi

Buka **Perangkat & kalibrasi** di dashboard:
1. **Posisi awal kemiringan**: tekan *Jadikan posisi sekarang sebagai posisi awal* setelah tiang/sensor terpasang kokoh.
2. **Kalibrasi kelembapan**: ambil nilai mentah tanah kering dan jenuh di lokasi.
3. **Ambang status**: sesuaikan dengan kajian geoteknik lereng. Nilai bawaan hanya ambang awal prototipe.
4. **Identitas node**: nama, desa, kecamatan, koordinat.

## Melatih ulang ML dengan data lapangan

1. Dashboard → **Data sensor** → *Unduh data latih ML*. Isi label dan run_id berdasarkan log eksperimen.
2. Pisahkan seluruh run untuk latih dan validasi. Dari MachineLearning, jalankan
   `python train_model.py --data train.csv --validation validation.csv --export candidate-model.json`.
   Setelah meninjau hasil validasi, salin candidate-model.json ke Dashboard/server/ml/model.json.
3. Dashboard → Perangkat & kalibrasi → *Muat ulang model* (tanpa restart server, tanpa flash ulang ESP32).

## Endpoint baru

| Method | Path | Keterangan |
|---|---|---|
| GET | `/api/ml` | Info model aktif |
| POST | `/api/ml/reload` | Muat ulang `server/ml/model.json` (operator) |
| PATCH | `/api/devices/:id` | Ubah nama/lokasi/koordinat node (operator) |
| POST | `/api/devices/:id/baseline` | Set posisi awal kemiringan dari pembacaan terakhir, atau `{ "mode": "clear" }` (operator) |
| GET | `/api/stream?device_id=*` | SSE semua node (dipakai daftar node & banner eskalasi) |
| POST | `/api/telemetry` | Ingest telemetry live; sequence harus meningkat dan event dipush ke SSE setelah state konsisten |
| POST | `/api/telemetry/backfill` | Simpan telemetry historis out-of-order tanpa mengubah state live perangkat |

## Keamanan

- Jangan commit `.env`; `SUPABASE_SERVICE_ROLE_KEY` hanya di backend.
- `LEWS_API_KEY` dan `STRATA_OPERATOR_KEY` harus berbeda, panjang, dan acak.
- Gunakan HTTPS/reverse proxy bila API dibuka ke internet.
