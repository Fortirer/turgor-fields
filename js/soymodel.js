// Optional fine-tuned soybean N model (models/n_soybean.json), produced by
// tools/finetune_soybean.py from field plots with measured biomass and tissue N.
// If the file is missing the app falls back to the literature-calibrated rules.

import { indices } from './nitrogen.js';

let cached;
export async function loadSoyModel() {
  if (cached !== undefined) return cached;
  try {
    const r = await fetch('models/n_soybean.json', { cache: 'no-cache' });
    cached = r.ok ? await r.json() : null;
  } catch { cached = null; }
  return cached;
}

/** Same single-image features as the training script: 5 bands + 11 HackIL indices + DAP. */
export function soyFeatures(scene, dap) {
  const f = { blue_B02: scene.blue, green_B03: scene.green, red_B04: scene.red, rededge_B05: scene.rededge, nir_B08: scene.nir, dap };
  Object.assign(f, indices(scene));
  return f;
}

export function scoreSoy(model, scene, dap) {
  const x = soyFeatures(scene, dap);
  let z = model.intercept;
  model.features.forEach((name, i) => {
    const v = Number.isFinite(x[name]) ? x[name] : model.scaler_mean[i];
    z += ((v - model.scaler_mean[i]) / model.scaler_scale[i]) * model.coef[i];
  });
  const p = 1 / (1 + Math.exp(-z));
  return { p, deficient: p >= model.threshold };
}
