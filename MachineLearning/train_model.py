"""STRATA LEWS - training model klasifikasi status longsor (4 kelas).

Alur:
  1. Muat dataset (CSV). Jika tidak ada, buat dataset SINTETIS.
  2. Latih & bandingkan beberapa model (Decision Tree, Random Forest,
     Logistic Regression sebagai pembanding).
  3. Pilih model berbasis pohon terbaik (bisa dijalankan di Node.js).
  4. Ekspor ke model.json -> dibaca backend (server/ml.mjs) untuk
     inferensi otomatis setiap kali telemetry masuk.

Fitur (urutan WAJIB sama dengan server/ml.mjs & firmware):
  soil_moisture_pct    kelembapan tanah terkalibrasi (%)
  tilt_change_deg      perubahan kemiringan terhadap baseline pemasangan (derajat)
  tilt_rate_deg_per_h  laju perubahan kemiringan (derajat/jam)
  vibration_rms_g      RMS getaran dinamis dalam satu window telemetry (g)
  vibration_p2p_g      peak-to-peak getaran dalam satu window telemetry (g)

Kelas: 0=normal, 1=waspada, 2=siaga, 3=longsor (urutan standar BNPB).

Sensor HC-SR04 (kotak debris di hilir) SENGAJA tidak dijadikan fitur: sensor
itu mengonfirmasi longsor yang sudah terjadi, sehingga lebih tepat dipakai
sebagai LABEL saat mengumpulkan data lapangan.

Contoh pemakaian:
  python train_model.py                       # data sintetis, ekspor default
  python train_model.py --data data_lapangan.csv --export ../strata/server/ml/model.json
"""

from __future__ import annotations

import argparse
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path

import joblib
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    accuracy_score,
    classification_report,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
)
from sklearn.model_selection import StratifiedGroupKFold, StratifiedKFold, cross_val_score, train_test_split
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.tree import DecisionTreeClassifier

ROOT = Path(__file__).resolve().parent
DEFAULT_DATASET = ROOT / "dataset_longsor.csv"
RESULTS_DIR = ROOT / "results"
DEFAULT_EXPORT = ROOT / "model.json"
RANDOM_STATE = 42

FEATURES = [
    "soil_moisture_pct",
    "tilt_change_deg",
    "tilt_rate_deg_per_h",
    "vibration_rms_g",
    "vibration_p2p_g",
]
FEATURE_LABELS = {
    "soil_moisture_pct": "Kelembapan tanah",
    "tilt_change_deg": "Perubahan kemiringan",
    "tilt_rate_deg_per_h": "Laju kemiringan",
    "vibration_rms_g": "Getaran (RMS)",
    "vibration_p2p_g": "Getaran (puncak)",
}
TARGET = "label"
CLASSES = ["normal", "waspada", "siaga", "longsor"]


# ---------------------------------------------------------------------------
# Dataset sintetis
# ---------------------------------------------------------------------------
def generate_synthetic_dataset(path: Path, n_per_class=(800, 500, 400, 300)) -> pd.DataFrame:
    """Data ILUSTRATIF, bukan hasil pengukuran lapangan.

    Tiap kelas dibangkitkan dari beberapa skenario agar model belajar bahwa
    status bisa dipicu oleh kombinasi berbeda (mis. tanah jenuh tanpa
    pergerakan vs. pergerakan pada tanah yang belum jenuh). Distribusi
    sengaja saling tumpang tindih supaya tidak identik dengan ambang aturan.
    """
    rng = np.random.default_rng(RANDOM_STATE)

    def pos_normal(mean, sd, size):
        return np.abs(rng.normal(mean, sd, size))

    def lognorm(median, sigma, size):
        return rng.lognormal(np.log(median), sigma, size)

    def block(n, soil, tilt, rate, vib, label):
        vib_rms = lognorm(vib, 0.45, n)
        return pd.DataFrame({
            "soil_moisture_pct": np.clip(rng.normal(*soil, n), 0, 100),
            "tilt_change_deg": pos_normal(*tilt, n),
            "tilt_rate_deg_per_h": pos_normal(*rate, n),
            "vibration_rms_g": vib_rms,
            "vibration_p2p_g": vib_rms * rng.normal(4.0, 0.6, n).clip(2.5, 6.5),
            TARGET: label,
        })

    n0, n1, n2, n3 = n_per_class
    parts = [
        # normal: kering-sedang, stabil
        block(int(n0 * 0.7), (35, 12), (0.25, 0.2), (0.04, 0.04), 0.004, "normal"),
        block(n0 - int(n0 * 0.7), (55, 6), (0.4, 0.25), (0.06, 0.05), 0.006, "normal"),
        # waspada: tanah mulai jenuh ATAU ada pergerakan kecil
        block(int(n1 * 0.5), (68, 7), (0.5, 0.3), (0.1, 0.08), 0.007, "waspada"),
        block(n1 - int(n1 * 0.5), (52, 10), (1.3, 0.4), (0.35, 0.15), 0.012, "waspada"),
        # siaga: jenuh + bergerak, atau pergerakan cepat
        block(int(n2 * 0.5), (82, 6), (2.2, 0.8), (0.8, 0.35), 0.02, "siaga"),
        block(n2 - int(n2 * 0.5), (65, 10), (3.0, 1.0), (1.4, 0.5), 0.035, "siaga"),
        # longsor: pergerakan besar & cepat, getaran tinggi, tanah sangat basah
        block(n3, (88, 6), (6.5, 2.5), (3.5, 1.5), 0.08, "longsor"),
    ]
    df = pd.concat(parts, ignore_index=True).sample(frac=1.0, random_state=RANDOM_STATE)
    df = df.reset_index(drop=True)
    df.to_csv(path, index=False, float_format="%.5f")
    return df


def load_dataset(path: Path, regenerate: bool) -> tuple[pd.DataFrame, bool]:
    if not path.is_file() and path.resolve() != DEFAULT_DATASET.resolve():
        raise FileNotFoundError(f"CSV tidak ditemukan: {path}")
    if regenerate or not path.exists():
        print(f"[INFO] Membuat dataset SINTETIS -> {path.name}")
        return generate_synthetic_dataset(path), True
    print(f"[INFO] Memuat dataset: {path}")
    df = pd.read_csv(path)
    synthetic = path.resolve() == DEFAULT_DATASET.resolve()
    return df, synthetic


def clean_labels(df: pd.DataFrame) -> pd.DataFrame:
    """Terima label teks (normal/waspada/siaga/longsor) atau angka 0-3."""
    if TARGET not in df.columns and "status" in df.columns:
        df = df.rename(columns={"status": TARGET})
    missing = sorted(set(FEATURES + [TARGET]) - set(df.columns))
    if missing:
        raise ValueError(f"Kolom CSV tidak lengkap: {missing}")
    labels = df[TARGET]
    if pd.api.types.is_numeric_dtype(labels):
        labels = labels.astype(int).map(dict(enumerate(CLASSES)))
    labels = labels.astype(str).str.strip().str.lower().replace({"awas": "longsor", "aman": "normal"})
    unknown = sorted(set(labels.dropna()) - set(CLASSES))
    if unknown:
        raise ValueError(f"Label tidak dikenal: {unknown}. Gunakan {CLASSES}.")
    df = df.assign(**{TARGET: labels})
    df[FEATURES] = df[FEATURES].apply(pd.to_numeric, errors="raise")
    if not np.isfinite(df[FEATURES].to_numpy()).all():
        raise ValueError("Fitur kosong atau tidak valid. Hapus pembacaan tersebut sebelum training.")
    return df


# ---------------------------------------------------------------------------
# Ekspor model pohon ke JSON (dibaca server/ml.mjs)
# ---------------------------------------------------------------------------
def tree_to_dict(estimator, model_classes, class_order: list[str]) -> dict:
    """model_classes = classes_ milik model induk. Pada Random Forest, tiap
    sub-pohon menyimpan nilai per kolom sesuai urutan classes_ induk."""
    tree = estimator.tree_
    est_classes = [str(c) for c in model_classes]
    index = [est_classes.index(c) if c in est_classes else None for c in class_order]
    values = []
    for node_value in tree.value:
        raw = np.asarray(node_value[0], dtype=float)
        total = raw.sum()
        probs = raw / total if total > 0 else np.ones_like(raw) / len(raw)
        values.append([round(float(probs[i]), 6) if i is not None else 0.0 for i in index])
    return {
        "feature": [int(f) for f in tree.feature],
        "threshold": [float(t) for t in tree.threshold],
        "left": [int(x) for x in tree.children_left],
        "right": [int(x) for x in tree.children_right],
        "value": values,
    }


def export_model_json(model, name: str, metrics: dict, df: pd.DataFrame, synthetic: bool, path: Path) -> dict:
    trees = model.estimators_ if hasattr(model, "estimators_") else [model]
    payload = {
        "format": "strata-tree-ensemble/v1",
        "model_name": name,
        "version": datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S"),
        "trained_at": datetime.now(timezone.utc).isoformat(),
        "synthetic_data": synthetic,
        "features": FEATURES,
        "feature_labels": FEATURE_LABELS,
        "classes": CLASSES,
        "n_training_rows": int(len(df)),
        "class_counts": {c: int((df[TARGET] == c).sum()) for c in CLASSES},
        "feature_ranges": {
            f: {"min": round(float(df[f].min()), 4), "max": round(float(df[f].max()), 4)} for f in FEATURES
        },
        "feature_importance": {
            f: round(float(v), 4) for f, v in zip(FEATURES, model.feature_importances_)
        },
        "metrics": metrics,
        "trees": [tree_to_dict(t, model.classes_, CLASSES) for t in trees],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    return payload


def save_confusion_matrix(y_true, y_pred, title: str, out: Path) -> None:
    cm = confusion_matrix(y_true, y_pred, labels=CLASSES)
    fig, ax = plt.subplots(figsize=(5.5, 4.6))
    ax.imshow(cm, cmap="Blues")
    ax.set_xticks(range(len(CLASSES)), [c.title() for c in CLASSES])
    ax.set_yticks(range(len(CLASSES)), [c.title() for c in CLASSES])
    for i in range(len(CLASSES)):
        for j in range(len(CLASSES)):
            ax.text(j, i, cm[i, j], ha="center", va="center",
                    color="white" if cm[i, j] > cm.max() / 2 else "black")
    ax.set_xlabel("Prediksi")
    ax.set_ylabel("Aktual")
    ax.set_title(title)
    fig.tight_layout()
    fig.savefig(out, dpi=150)
    plt.close(fig)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def run_ids(df: pd.DataFrame, path: Path) -> pd.Series:
    if "run_id" not in df:
        raise ValueError(f"Kolom run_id wajib diisi: {path}")
    ids = df["run_id"].fillna("").astype(str).str.strip()
    if ids.eq("").any():
        raise ValueError(f"Ada run_id kosong: {path}")
    return ids


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", type=Path, default=DEFAULT_DATASET, help="CSV dataset (default: dataset sintetis)")
    parser.add_argument("--validation", type=Path, help="CSV validasi dari run yang terpisah")
    parser.add_argument("--regenerate", action="store_true", help="Bangkitkan ulang dataset sintetis bawaan")
    parser.add_argument("--export", type=Path, action="append", default=None,
                        help="Lokasi model.json (boleh diulang). Default: ./model.json")
    args = parser.parse_args()

    if args.regenerate and args.data.resolve() != DEFAULT_DATASET.resolve():
        parser.error("--regenerate hanya untuk dataset sintetis bawaan.")
    if args.data.resolve() != DEFAULT_DATASET.resolve() and args.validation is None:
        parser.error("Data eksperimen perlu --validation dari run yang terpisah.")
    if args.validation is not None and args.data.resolve() == DEFAULT_DATASET.resolve():
        parser.error("Gunakan --data dengan CSV eksperimen saat memakai --validation.")
    if not args.data.is_file() and args.data.resolve() != DEFAULT_DATASET.resolve():
        parser.error(f"CSV tidak ditemukan: {args.data}")
    if args.validation is not None and not args.validation.is_file():
        parser.error(f"CSV validasi tidak ditemukan: {args.validation}")

    df, synthetic = load_dataset(args.data, args.regenerate)
    df = clean_labels(df)
    present = [c for c in CLASSES if (df[TARGET] == c).any()]
    if len(present) < 2:
        raise ValueError("Dataset minimal harus memiliki 2 kelas.")
    print("[INFO] Distribusi kelas:", df[TARGET].value_counts().reindex(CLASSES, fill_value=0).to_dict())

    X = df[FEATURES].astype(float).values
    y = df[TARGET].values
    if synthetic:
        X_train, X_test, y_train, y_test = train_test_split(
            X, y, test_size=0.2, random_state=RANDOM_STATE, stratify=y)
        cv = StratifiedKFold(n_splits=5, shuffle=True, random_state=RANDOM_STATE)
        evaluated_on = "20% data sintetis (model akhir dilatih ulang pada 100%)"
    else:
        validation = clean_labels(pd.read_csv(args.validation))
        train_groups = run_ids(df, args.data)
        test_groups = run_ids(validation, args.validation)
        if set(train_groups) & set(test_groups):
            raise ValueError("run_id yang sama muncul di data latih dan validasi.")
        if "event_id" in df and "event_id" in validation:
            if set(df.event_id.dropna()) & set(validation.event_id.dropna()):
                raise ValueError("Pembacaan yang sama muncul di data latih dan validasi.")
        if set(validation[TARGET]) != set(present):
            raise ValueError("Data latih dan validasi harus mencakup kelas yang sama.")
        folds = min(5, int(df.assign(run=train_groups).groupby(TARGET).run.nunique().min()))
        if folds < 2:
            raise ValueError("Kumpulkan minimal dua run latih berbeda per kelas untuk validasi silang.")
        X_train, y_train = X, y
        X_test = validation[FEATURES].to_numpy(dtype=float)
        y_test = validation[TARGET].to_numpy()
        group_cv = StratifiedGroupKFold(n_splits=folds, shuffle=True, random_state=RANDOM_STATE)
        cv = list(group_cv.split(X_train, y_train, groups=train_groups))
        if any(set(y_train[train]) != set(present) for train, _ in cv):
            raise ValueError("Run latih belum cukup merata untuk validasi silang. Tambah run per kelas.")
        evaluated_on = f"{test_groups.nunique()} run validasi terpisah ({len(validation)} pembacaan)"

    RESULTS_DIR.mkdir(exist_ok=True)

    candidates = {
        "Decision Tree": DecisionTreeClassifier(max_depth=6, min_samples_leaf=4,
                                                class_weight="balanced", random_state=RANDOM_STATE),
        "Random Forest": RandomForestClassifier(n_estimators=40, max_depth=7, min_samples_leaf=3,
                                                class_weight="balanced", random_state=RANDOM_STATE, n_jobs=-1),
        # Pembanding saja (tidak diekspor): butuh scaling & bukan model pohon.
        "Logistic Regression": make_pipeline(StandardScaler(), LogisticRegression(max_iter=2000, class_weight="balanced")),
    }
    exportable = {"Decision Tree", "Random Forest"}

    rows, reports, trained = [], [], {}
    for name, model in candidates.items():
        cv_f1 = cross_val_score(model, X_train, y_train, cv=cv, scoring="f1_macro")
        model.fit(X_train, y_train)
        pred = model.predict(X_test)
        trained[name] = model
        danger_mask = np.isin(y_test, ["siaga", "longsor"])
        danger_recall = float(np.mean(np.isin(pred[danger_mask], ["siaga", "longsor"]))) if danger_mask.any() else None
        rows.append({
            "Model": name,
            "Accuracy": accuracy_score(y_test, pred),
            "Precision_macro": precision_score(y_test, pred, average="macro", zero_division=0),
            "Recall_macro": recall_score(y_test, pred, average="macro", zero_division=0),
            "F1_macro": f1_score(y_test, pred, average="macro", zero_division=0),
            "CV_F1_macro_mean": cv_f1.mean(),
            "CV_F1_macro_std": cv_f1.std(),
            # Seberapa sering kondisi berbahaya (siaga/longsor) TIDAK terlewat.
            "Danger_recall": danger_recall,
            "Exportable": name in exportable,
        })
        reports.append(f"\n=== {name} ===\n" + classification_report(
            y_test, pred, labels=CLASSES, zero_division=0))
        save_confusion_matrix(y_test, pred, f"Confusion Matrix - {name}",
                              RESULTS_DIR / f"confusion_matrix_{name.lower().replace(' ', '_')}.png")

    bench = pd.DataFrame(rows).sort_values("F1_macro", ascending=False)
    bench.to_csv(RESULTS_DIR / "model_benchmark_results.csv", index=False)
    (RESULTS_DIR / "classification_reports.txt").write_text("".join(reports), encoding="utf-8")
    print("\n=== BENCHMARK (data uji) ===")
    print(bench.to_string(index=False, float_format=lambda v: f"{v:.4f}"))

    # Pilih model pohon: utamakan recall bahaya, lalu F1 makro.
    tree_rows = bench[bench["Exportable"]].copy()
    tree_rows["rank_key"] = list(zip(tree_rows["Danger_recall"].fillna(0).round(3), tree_rows["F1_macro"].round(4)))
    rank_column = "rank_key" if synthetic else "CV_F1_macro_mean"
    best_name = tree_rows.sort_values(rank_column, ascending=False).iloc[0]["Model"]
    best = trained[best_name]
    best_row = bench[bench["Model"] == best_name].iloc[0]
    print(f"\n[INFO] Model terpilih untuk backend: {best_name}")

    final_model = best
    if synthetic:
        final_model = type(best)(**best.get_params()).fit(X, y)

    metrics = {
        "evaluated_on": evaluated_on,
        "accuracy": round(float(best_row["Accuracy"]), 4),
        "f1_macro": round(float(best_row["F1_macro"]), 4),
        "cv_f1_macro_mean": round(float(best_row["CV_F1_macro_mean"]), 4),
        "danger_recall": None if pd.isna(best_row["Danger_recall"]) else round(float(best_row["Danger_recall"]), 4),
    }
    exports = args.export or [DEFAULT_EXPORT]
    payload = None
    for out in exports:
        payload = export_model_json(final_model, best_name, metrics, df, synthetic, out)
        print(f"[INFO] model.json ditulis -> {out}")
    joblib.dump(final_model, ROOT / "best_landslide_model.pkl")

    # Vektor uji agar implementasi JavaScript bisa diverifikasi identik.
    sample = X_test[:200]
    proba = final_model.predict_proba(sample)
    order = [list(final_model.classes_).index(c) if c in final_model.classes_ else None for c in CLASSES]
    check = {
        "features": FEATURES,
        "rows": [
            {"x": [round(float(v), 6) for v in row],
             "proba": [round(float(p[i]), 6) if i is not None else 0.0 for i in order]}
            for row, p in zip(sample, proba)
        ],
    }
    (RESULTS_DIR / "js_parity_vectors.json").write_text(json.dumps(check), encoding="utf-8")

    summary = [
        "STRATA LEWS - RINGKASAN TRAINING",
        f"Dataset            : {args.data.name} ({'SINTETIS' if synthetic else 'data pengguna'})",
        f"Jumlah baris       : {len(df)}",
        f"Distribusi kelas   : {payload['class_counts']}",
        f"Model terpilih     : {best_name} ({len(payload['trees'])} pohon)",
        f"Evaluasi           : {evaluated_on}",
        f"F1 makro (uji)     : {metrics['f1_macro']}",
        f"Recall bahaya      : {metrics['danger_recall']}",
        f"Fitur              : {', '.join(FEATURES)}",
        f"Feature importance : {payload['feature_importance']}",
        "",
        "PERHATIAN: angka di atas dari data sintetis hanya membuktikan alur berjalan,"
        " bukan akurasi deteksi longsor di lapangan." if synthetic else
        "Validasi dengan data lapangan dari lokasi/waktu berbeda sebelum dipakai operasional.",
    ]
    (RESULTS_DIR / "run_summary.txt").write_text("\n".join(summary), encoding="utf-8")
    print("\n" + "\n".join(summary))


if __name__ == "__main__":
    main()
