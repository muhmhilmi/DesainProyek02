// Inferensi model ML (Random Forest / Decision Tree hasil train_model.py) di Node.js.
// Model dibaca dari server/ml/model.json; ganti file itu lalu restart API (atau
// panggil reloadModel) untuk memakai hasil training baru, tanpa flash ulang ESP32.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ml', 'model.json');
let model = null;
let loadError = null;
let modelPath = process.env.STRATA_MODEL_PATH || DEFAULT_PATH;

export async function loadModel(file = modelPath) {
  modelPath = file;
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (parsed.format !== 'strata-tree-ensemble/v1' || !Array.isArray(parsed.trees) || !parsed.trees.length) {
      throw new Error('format model.json tidak dikenali');
    }
    model = parsed;
    loadError = null;
    console.log(`[ml] model ${parsed.model_name} v${parsed.version} dimuat (${parsed.trees.length} pohon, ${parsed.synthetic_data ? 'data sintetis' : 'data lapangan'})`);
  } catch (error) {
    model = null;
    loadError = error.code === 'ENOENT' ? 'model.json belum tersedia' : error.message;
    console.warn(`[ml] model tidak aktif: ${loadError}`);
  }
  return modelInfo();
}

export function modelInfo() {
  if (!model) return { available: false, error: loadError };
  const { trees, ...meta } = model;
  return { available: true, n_trees: trees.length, ...meta };
}

// Telusuri satu pohon; sekaligus hitung kontribusi tiap fitur terhadap
// probabilitas setiap kelas (metode "tree interpreter": selisih nilai node
// anak dan induk di sepanjang jalur keputusan).
function walk(tree, x, contrib) {
  let node = 0;
  while (tree.left[node] !== -1) {
    const f = tree.feature[node];
    const next = x[f] <= tree.threshold[node] ? tree.left[node] : tree.right[node];
    const parent = tree.value[node];
    const child = tree.value[next];
    for (let c = 0; c < child.length; c++) contrib[f][c] += child[c] - parent[c];
    node = next;
  }
  return { leaf: tree.value[node], bias: tree.value[0] };
}

/**
 * @param {Record<string, number|null>} features nilai fitur sesuai model.features
 * @returns {null | {level, confidence, probabilities, contributions, missing, out_of_range, model_version, synthetic}}
 */
export function predict(features) {
  if (!model) return null;
  const names = model.features;
  const missing = names.filter(name => typeof features[name] !== 'number' || !Number.isFinite(features[name]));
  // Fitur penting yang hilang membuat prediksi tidak bermakna; jangan menebak.
  if (missing.length) return { level: null, missing, reason: `Fitur belum tersedia: ${missing.map(n => model.feature_labels?.[n] || n).join(', ')}` };

  const x = names.map(name => features[name]);
  const nClasses = model.classes.length;
  const proba = new Array(nClasses).fill(0);
  const bias = new Array(nClasses).fill(0);
  const contrib = names.map(() => new Array(nClasses).fill(0));
  for (const tree of model.trees) {
    const result = walk(tree, x, contrib);
    for (let c = 0; c < nClasses; c++) { proba[c] += result.leaf[c]; bias[c] += result.bias[c]; }
  }
  const n = model.trees.length;
  for (let c = 0; c < nClasses; c++) { proba[c] /= n; bias[c] /= n; }
  for (const row of contrib) for (let c = 0; c < nClasses; c++) row[c] /= n;

  let best = 0;
  for (let c = 1; c < nClasses; c++) if (proba[c] > proba[best]) best = c;

  const contributions = names.map((name, i) => ({
    feature: name,
    label: model.feature_labels?.[name] || name,
    value: x[i],
    // dampak fitur terhadap probabilitas kelas yang diprediksi (+ mendorong, - menahan)
    impact: Number(contrib[i][best].toFixed(4)),
  })).sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact));

  const outOfRange = names.filter(name => {
    const r = model.feature_ranges?.[name];
    return r && (features[name] < r.min || features[name] > r.max);
  });

  return {
    level: model.classes[best],
    confidence: Number(proba[best].toFixed(4)),
    probabilities: Object.fromEntries(model.classes.map((c, i) => [c, Number(proba[i].toFixed(4))])),
    base_rate: Object.fromEntries(model.classes.map((c, i) => [c, Number(bias[i].toFixed(4))])),
    contributions,
    out_of_range: outOfRange,
    model_name: model.model_name,
    model_version: model.version,
    synthetic: model.synthetic_data === true,
  };
}
