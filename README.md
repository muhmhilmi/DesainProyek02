# STRATA LEWS — MongoDB + Real-Time Dashboard

STRATA adalah prototype *Landslide Early Warning System* untuk mengalirkan telemetri sensor fisik dari ESP32, memproses indikator risiko di backend, menampilkan pembacaan terkini secara real-time, dan menyimpan riwayat ke MongoDB Atlas.

## Jalankan dengan Docker

Buka Docker Desktop dalam mode Linux containers dan gunakan Docker Compose 2.24 atau lebih baru. Dari folder proyek, salin konfigurasi contoh jika belum memiliki `.env`.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
docker compose up --build -d --wait
docker compose ps
Invoke-RestMethod http://127.0.0.1:3001/api/health
```

Buka dashboard di http://127.0.0.1:3001. Nginx menyajikan build React dan meneruskan `/api`, termasuk stream SSE, ke backend Node.js melalui jaringan internal Compose. Jika port 3001 sudah dipakai backend npm, hentikan proses lama atau atur `STRATA_HOST_PORT` di `.env`.

- **Demo lokal.** Gunakan `NODE_ENV=development` dengan `MONGODB_URI` kosong. Penyimpanan JSON memakai folder `data/` yang sama dengan mode npm, sehingga riwayat tetap tersedia setelah container dibuat ulang. Jalankan satu backend pada satu waktu saat memakai folder tersebut.
- **MongoDB Atlas.** Isi `MONGODB_URI`, `MONGODB_DB_NAME`, `LEWS_API_KEY`, dan `STRATA_OPERATOR_KEY` di `.env`. Untuk deployment, gunakan `NODE_ENV=production` dan pastikan Atlas mengizinkan IP publik jaringan host Docker. Gunakan HTTPS untuk akses publik. Compose mengirim konfigurasi ke backend saat startup. Build dashboard memakai `/api` pada origin yang sama.
- **ESP32 di jaringan lokal.** Atur `STRATA_BIND_IP` di `.env` ke alamat IPv4 LAN komputer, misalnya 192.168.1.100, lalu jalankan kembali `docker compose up -d --wait`. Buka dashboard dengan alamat LAN tersebut. Arahkan URL telemetri dan heartbeat ESP32 ke alamat dan port yang sama, izinkan koneksi di firewall, dan cocokkan `API_KEY` di firmware dengan `LEWS_API_KEY`. Isi `STRATA_OPERATOR_KEY` sebelum membuka akses LAN. Firmware tetap di-flash ke ESP32 lewat alur Arduino yang biasa.

```powershell
docker compose logs -f
docker compose down
```

Untuk menguji alur lengkap melalui Nginx, jalankan perintah berikut pada instance demo atau database tes. Smoke test menulis telemetri, konfigurasi, dan audit uji.

```powershell
docker compose exec -e API_BASE=http://web:8080 api npm run smoke-test
```

Skrip `migrate:json` dan `migrate:supabase` juga tersedia lewat `docker compose exec api npm run <nama-skrip>`. Isi variabel migrasi yang diperlukan dan jalankan kembali `docker compose up -d --wait` agar container membaca perubahan `.env`.

## Arsitektur komunikasi

```text
MPU6050 + sensor kelembapan / hujan / baterai
                    │
                    ▼
                  ESP32
       HTTP POST + API key perangkat
                    │
                    ▼
      Backend Node.js (port 3001)
       ├─ validasi dan deduplikasi
       ├─ hitung indikator risiko / tren
       ├─ simpan pembacaan ke MongoDB
       └─ SSE push ke browser secepatnya
                    │                  ▲
                    ▼                  │ SSE (push, bukan polling)
             MongoDB Atlas        React Dashboard
                    ▲                  │
                    └──── riwayat ─────┘
                         via API
```

ESP32 **tidak** terhubung langsung ke MongoDB maupun browser. ESP32 hanya mengirim data ke backend; setelah pembacaan tersimpan, backend mendorong event terkini ke dashboard melalui **Server-Sent Events (SSE)**. Ketika halaman riwayat dibuka, data diambil melalui endpoint backend yang membaca koleksi MongoDB. Pola ini menjaga kredensial database hanya berada di server dan menghindari polling tiap beberapa detik.

## 1. Siapkan MongoDB Atlas

1. Buat cluster di MongoDB Atlas dan buat database user terpisah untuk aplikasi.
2. Di **Network Access**, izinkan alamat IP server backend. Untuk pengujian lokal, tambahkan IP publik jaringan yang menjalankan backend; untuk deployment, gunakan alamat egress server tersebut. Hindari `0.0.0.0/0` untuk penggunaan selain eksperimen sementara.
3. Pilih **Connect → Drivers → Node.js**, salin connection string, lalu ganti username/password placeholder. Panduan resmi: [MongoDB Node.js Driver — Get Started](https://www.mongodb.com/docs/drivers/node/current/get-started/) dan [connection targets](https://www.mongodb.com/docs/drivers/node/current/connect/connection-targets/).

Database default bernama `strata_lews`. Backend membuat indeks untuk `device_id`, timestamp, event ID, alert, konfigurasi, dan audit saat startup.

## 2. Konfigurasi aplikasi

Gunakan Node.js 20+ dan npm. Dari folder proyek:

```powershell
Copy-Item .env.example .env
npm install
```

Edit `.env` dan isi setidaknya:

```dotenv
PORT=3001
NODE_ENV=development
MONGODB_URI=mongodb+srv://USERNAME:PASSWORD@CLUSTER_HOST/strata_lews?retryWrites=true&w=majority
MONGODB_DB_NAME=strata_lews
CORS_ORIGIN=http://localhost:5173
LEWS_API_KEY=ganti-dengan-kunci-perangkat-yang-panjang-dan-acak
STRATA_OPERATOR_KEY=ganti-dengan-kunci-operator-yang-berbeda
```

Baris `MONGODB_URI` pada `.env.example` sengaja kosong agar mode lokal bisa langsung berjalan; untuk memakai cloud, ganti dengan URI valid dari Atlas. Gunakan URL dan kredensial dari Atlas Anda sendiri. Jika password mengandung karakter khusus seperti `@`, `:`, `/`, `?`, atau `#`, lakukan URL-encoding pada bagian username/password connection string. **Jangan** menaruh `MONGODB_URI`, `LEWS_API_KEY`, atau `STRATA_OPERATOR_KEY` dalam variabel `VITE_*`, kode frontend, repository publik, maupun firmware. `LEWS_API_KEY` memang dimasukkan ke firmware perangkat sebagai kunci ingest, tetapi jangan gunakan kredensial database atau kunci operator sebagai penggantinya.

Untuk mode demo lokal tanpa Atlas, kosongkan `MONGODB_URI`; backend menggunakan penyimpanan JSON lokal. Mode lokal ini hanya fallback pengembangan, bukan target penyimpanan cloud.

## 3. Jalankan backend dan frontend

Terminal pertama:

```powershell
npm run server
```

Terminal kedua:

```powershell
npm run dev
```

Buka URL Vite yang tampil, umumnya `http://localhost:5173`. Vite meneruskan `/api` ke backend di `http://localhost:3001`. Endpoint `GET /api/health` menampilkan storage aktif (`mongodb-atlas` atau `json-local`).

Jika frontend dan backend dideploy pada origin terpisah, set `VITE_API_BASE_URL` ke URL publik backend lalu set `CORS_ORIGIN` ke origin frontend. Pastikan hosting/proxy tidak melakukan buffering terhadap respons `text/event-stream`; kalau SSE dibuffer, pembaruan bisa terlihat terlambat.

## 4. Sambungkan ESP32

Pada `firmware_esp32_telemetry.ino`, sesuaikan:

```cpp
const char* WIFI_SSID = "SSID_WIFI";
const char* WIFI_PASSWORD = "PASSWORD_WIFI";
const char* API_URL = "http://192.168.1.100:3001/api/telemetry";
const char* HEARTBEAT_URL = "http://192.168.1.100:3001/api/heartbeat";
const char* API_KEY = "SAMA_DENGAN_LEWS_API_KEY_DI_ENV";
```

Ganti `192.168.1.100` dengan **alamat IPv4 LAN komputer yang menjalankan backend**; jangan gunakan `localhost` karena `localhost` pada ESP32 menunjuk ke ESP32 itu sendiri. Komputer dan ESP32 harus dapat saling menjangkau di jaringan yang sama, firewall harus mengizinkan port 3001, dan backend harus aktif. Periksa alamat komputer dengan `ipconfig` di Windows.

Jika backend dipublikasikan di internet, arahkan URL firmware ke domain **backend HTTPS** yang bisa diakses ESP32. Jangan pernah memasukkan connection string Atlas ke ESP32. Untuk penerapan lapangan, gunakan konfigurasi TLS dengan sertifikat CA yang tepercaya dan jaringan/backhaul yang tersedia; bila tidak ada internet maupun jalur komunikasi, data hanya dapat masuk ke antrean lokal ESP32 sampai koneksi kembali.

## 5. Migrasi data lama

Migrasi bersifat *copy-first*: data sumber tidak dihapus dan skrip menggunakan upsert agar dapat dijalankan kembali.

### Dari database Supabase yang lama

1. Isi `.env` sementara dengan `SUPABASE_URL` dan `SUPABASE_MIGRATION_KEY`. Gunakan service-role/secret key yang memiliki izin membaca seluruh tabel/view terkait. Jangan gunakan publishable/anon key apabila dibatasi RLS.
2. Jalankan:

```powershell
npm run migrate:supabase
```

Skrip memindahkan `devices`, `device_configs`, `telemetry_operational`, `alerts`, `events`, dan `audit_logs` ke koleksi `devices`, `configs`, `readings`, `alerts`, `events`, dan `audit`. Field `api_key_hash` tidak ikut disalin. Skrip ini tidak menghapus tabel atau data di Supabase.
3. Verifikasi jumlah perangkat, jumlah pembacaan, dashboard, alert, dan audit trail di MongoDB. Setelah hasilnya benar, hapus `SUPABASE_URL` serta `SUPABASE_MIGRATION_KEY` dari `.env` dan cabut/rotasi kunci migrasi sesuai kebijakan Anda.

### Dari penyimpanan JSON lokal

Jika pernah menggunakan backend fallback JSON, jalankan:

```powershell
npm run migrate:json
```

Data di file lokal tetap dibiarkan; skrip hanya menambahkan dokumen yang belum ada di MongoDB.

## 6. Latensi dan perilaku real-time

**Latensi 0 ms secara fisik tidak realistis.** Data harus melewati sampling sensor, ESP32, Wi-Fi, jaringan, backend, dan penyimpanan. Desain saat ini mengurangi latensi tampilan dengan cara:

- Firmware demo mengambil dan mengirim sampel nominal setiap 1 detik (`SAMPLE_INTERVAL_MS`); ini mengurangi jeda sampling, tetapi dapat meningkatkan pemakaian baterai dan jumlah write ke Atlas. Interval ini bisa dinaikkan bila dibutuhkan.
- Dashboard memakai satu koneksi SSE yang terus terbuka, bukan menunggu siklus polling.
- Backend mendorong reading segera setelah reading berhasil disimpan di MongoDB.
- Backend menggunakan satu `MongoClient` dengan connection pool dan indeks pembacaan berdasarkan perangkat/timestamp.
- Riwayat dimuat lewat REST API backend; pembacaan baru dari SSE ditambahkan ke tampilan tanpa harus mengunduh seluruh riwayat setiap sampel.
- Polling cadangan hanya dilakukan setiap 60 detik untuk menyegarkan ringkasan jika stream terputus.

Di UI, `ingest_latency_ms` yang ditampilkan di kartu adalah waktu kerja backend **sebelum write MongoDB**; respons ingest juga mengembalikan `server_latency_ms` yang mencakup handler sampai operasi penyimpanan selesai. Keduanya **bukan** total latensi sensor-ke-layar. Untuk mengukur latensi end-to-end secara sahih, sinkronkan jam ESP32 dan server, simpan waktu pembacaan serta waktu penerimaan, lalu ukur juga waktu render browser atau beri ID korelasi pada event.

Pada deployment yang sama-sama online, tempatkan backend di wilayah yang dekat dengan cluster Atlas dan jaringan perangkat. Jika backend dijalankan di laptop lokal sementara Atlas berada di cloud, koneksi internet laptop dan RTT ke Atlas tetap memengaruhi waktu penyimpanan. SSE mengurangi delay browser setelah backend menerima data, tetapi tidak dapat menghilangkan delay sensor atau jaringan.

## API yang tersedia

- `GET /api/health`
- `POST /api/auth/login`, `GET /api/auth/session` — sesi operator
- `GET /api/stream?device_id=LEWS-001` — SSE real-time
- `GET /api/devices`
- `GET /api/dashboard?device_id=LEWS-001&hours=24`
- `GET /api/telemetry?device_id=LEWS-001&limit=200` — riwayat terbaru
- `GET /api/alerts`
- `GET /api/events`
- `GET /api/config?device_id=LEWS-001`
- `GET /api/audit` — memerlukan sesi operator
- `POST /api/telemetry` — kunci perangkat via `X-Device-Key`
- `POST /api/heartbeat` — kunci perangkat via `X-Device-Key`
- `PATCH /api/alerts/:id` — sesi operator
- `PATCH /api/config` — sesi operator

## Pengujian

```powershell
npm run build
npm run lint
npm run smoke-test
```

Smoke test memeriksa health API, penulisan telemetri, deduplikasi, sequence gap, endpoint dashboard, registrasi perangkat, dan jalur stream SSE. Tes ini dapat dijalankan dengan fallback JSON tanpa kredensial cloud; untuk menguji migrasi dan penyimpanan MongoDB online, isi URI Atlas yang valid di `.env`.

## Batas teknis prototipe

- Risk Index berbasis rule dan bobot adalah indikator prototipe, bukan probabilitas kejadian longsor yang tervalidasi.
- `vibration_mps2` masih berupa deviasi magnitudo percepatan dari gravitasi dan belum merupakan metrik vibrasi tervalidasi.
- Persentase kelembapan tanah, intensitas hujan (mm/jam), dan persentase baterai memerlukan kalibrasi terhadap sensor/rangkaian yang benar-benar digunakan.
- Untuk simulasi bencana atau penerapan lapangan, sistem ini belum boleh dijadikan satu-satunya sumber keputusan evakuasi. Diperlukan pengujian sensor, kalibrasi threshold, fail-safe, supervisi manusia, dan jalur komunikasi cadangan.
