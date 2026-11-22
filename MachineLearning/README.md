# STRATA ML — Model Klasifikasi Status Longsor

Melatih model 4 kelas (**normal, waspada, siaga, longsor**) dan mengekspornya ke `model.json` yang langsung dipakai backend Node.js STRATA. Setiap data sensor yang masuk otomatis diprediksi, tanpa Python di server dan tanpa flash ulang ESP32.

```text
ESP32 ──► Node API: hitung fitur ──► server/ml.mjs membaca model.json ──► prediksi + faktor berpengaruh ──► dashboard
                                         ▲
                     train_model.py ─────┘ (ekspor model.json)
```

## Fitur (urutan tetap)

| Kolom | Arti | Satuan |
|---|---|---|
| `soil_moisture_pct` | Kelembapan tanah terkalibrasi | % |
| `tilt_change_deg` | Perubahan kemiringan terhadap posisi pemasangan | derajat |
| `tilt_rate_deg_per_h` | Laju perubahan kemiringan (30 menit) | derajat/jam |
| `vibration_rms_g` | RMS getaran per jendela 15 dtk | g |
| `vibration_p2p_g` | Peak-to-peak getaran per jendela 15 dtk | g |
| `label` | `normal` / `waspada` / `siaga` / `longsor` (atau 0–3) | |

Sensor HC-SR04 (kotak debris) **tidak** dijadikan fitur karena ia mendeteksi longsor yang sudah terjadi. Data itu dipakai sebagai **label** "longsor" yang nyata saat mengumpulkan data lapangan.

## Menjalankan

```bash
python -m venv .venv && .venv\Scripts\activate      # Windows
pip install -r requirements.txt
python train_model.py --export ../DesainProyek02-main/server/ml/model.json
```

Tanpa `--data`, script memakai/membuat `dataset_longsor.csv` (2.000 baris **sintetis**). Untuk data lapangan:

```bash
python train_model.py --data data_lapangan.csv --export ../DesainProyek02-main/server/ml/model.json
```

CSV data lapangan bisa diunduh dari dashboard (Data sensor → *Unduh data latih ML*), lalu kolom `label` diisi petugas.

## Yang dilakukan script

1. Validasi kolom & label.
2. Membandingkan Decision Tree, Random Forest, dan Logistic Regression (pembanding) dengan hold-out 20% dan 5-fold CV.
3. Memilih model pohon dengan **recall kondisi bahaya** (siaga/longsor tidak terlewat) tertinggi, lalu F1 makro.
4. Melatih ulang model terpilih pada 100% data dan mengekspor `model.json`.
5. Menyimpan confusion matrix, laporan klasifikasi, ringkasan, dan `results/js_parity_vectors.json` (vektor uji untuk memastikan inferensi JavaScript identik dengan scikit-learn).

## Hasil run saat ini (data sintetis)

Random Forest 40 pohon: F1 makro 0,94, recall kondisi bahaya 99%. Implementasi JavaScript cocok dengan scikit-learn (0 dari 200 vektor uji berbeda label).

> **Penting:** angka ini dari data sintetis dan hanya membuktikan alur berjalan. Angka ini bukan akurasi deteksi longsor di lapangan. Model memberi tanda "dilatih dengan data sintetis" di dashboard sampai dilatih ulang dengan data asli. Saat data lapangan tersedia, pisahkan data latih/uji berdasarkan waktu atau kejadian (bukan acak per baris) agar evaluasi tidak bocor.

## Perubahan dari versi sebelumnya

- 3 kelas (Normal/Siaga/Bahaya) → 4 kelas sesuai urutan BNPB.
- Fitur RMS per sumbu X/Y/Z diganti fitur yang benar-benar dihasilkan alat: kelembapan, perubahan & laju kemiringan, getaran. Kemiringan sebelumnya tidak dipakai sama sekali, padahal itu indikator gerakan lereng yang paling langsung.
- Ekspor TinyML (`model.h`, `scaler_params.h`) dihapus karena inferensi kini di server. StandardScaler tidak diperlukan untuk model pohon.
- Sketch `ESP32_Landslide.ino` yang disebut README lama memang tidak ada di zip; tidak diperlukan lagi.
