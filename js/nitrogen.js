// Corn nitrogen-deficiency risk using the N Scout models from Ciampitti Lab
// (https://github.com/Ciampitti-Lab/HackIL, MIT). Logistic regressions exported
// to JSON by tools/export_hackil_models.py and evaluated here in the browser.
//
// Stages follow HackIL: V6..V10 = planting + 30/34/38/42/46 days. For each stage
// the nearest cloud-free scene within +/- MAX_GAP days is used; missing stages are
// filled with the training means (the models were trained with stage dropout for this).

import { addDays } from './weather.js';

export const STAGE_OFFSETS = { V6: 30, V7: 34, V8: 38, V9: 42, V10: 46 };
const MAX_GAP = 6;
const BAND_FEATS = { blue: 'blue_B02', green: 'green_B03', red: 'red_B04', rededge: 'rededge_B05', nir: 'nir_B08' };

let MODELS = null;
export async function loadModels() {
  if (!MODELS) {
    const [rs, fusion] = await Promise.all(['models/n_remote_sensing.json', 'models/n_fusion.json'].map((p) => fetch(p).then((r) => r.json())));
    MODELS = { rs, fusion };
  }
  return MODELS;
}

/** Same spectral indices as HackIL data/sentinel2_getter.py (reflectance 0-1). */
export function indices({ blue, green, red, rededge, nir }) {
  const ndvi = (nir - red) / (nir + red);
  return {
    NDVI: ndvi,
    GNDVI: (nir - green) / (nir + green),
    NDRE: (nir - rededge) / (nir + rededge),
    EVI2: (2.5 * (nir - red)) / (nir + 2.4 * red + 1),
    CIrededge: nir / rededge - 1,
    NIRv: nir * ndvi,
    SAVI: (1.5 * (nir - red)) / (nir + red + 0.5),
    OSAVI: (nir - red) / (nir + red + 0.16),
    TGI: green - 0.39 * red - 0.61 * blue,
    MCARI: (rededge - red - 0.2 * (rededge - green)) * (rededge / red),
    OCARI: (rededge - red - 0.2 * (rededge - green)) / (rededge / red),
  };
}

const dayDiff = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);

export function stageScenes(planting, scenes) {
  const clear = scenes.filter((s) => s.clear && s.nir != null);
  const out = {};
  for (const [stage, off] of Object.entries(STAGE_OFFSETS)) {
    const target = addDays(planting, off);
    let best = null;
    for (const s of clear) {
      const g = dayDiff(s.date, target);
      if (g <= MAX_GAP && (!best || g < best.gap)) best = { scene: s, gap: g };
    }
    out[stage] = { target, ...(best || {}) };
  }
  return out;
}

export function weatherFeatures(planting, wx) {
  const v6 = addDays(planting, 30), v10 = addDays(planting, 46);
  const win = (a, b) => wx.filter((r) => r.date >= a && r.date <= b && r.tmax != null && !r.forecast);
  const gdd = (rows) => rows.reduce((s, r) => s + Math.max(0, (r.tmax + r.tmin) / 2 - 10), 0);
  const pre = win(planting, v6), mid = win(v6, v10);
  if (!pre.length) return {};
  const f = { gdd_plant_v6: gdd(pre), precp_plant_v6_mm: pre.reduce((s, r) => s + (r.rain || 0), 0) };
  if (mid.length) {
    f.gdd_v6_v10 = gdd(mid);
    f.precp_v6_v10_mm = mid.reduce((s, r) => s + (r.rain || 0), 0);
    f.heat_days_v6_v10 = mid.filter((r) => r.tmax > 35).length;
    f.solar_v6_v10_mjm2d = mid.reduce((s, r) => s + (r.solar || 0), 0) / mid.length;
  }
  return f;
}

function score(model, values) {
  let z = model.intercept, imputed = 0;
  model.features.forEach((name, i) => {
    let x = values[name];
    if (x == null || !Number.isFinite(x)) { x = model.col_means[i]; imputed++; }
    z += ((x - model.scaler_mean[i]) / model.scaler_scale[i]) * model.coef[i];
  });
  const p = 1 / (1 + Math.exp(-z));
  return { p, threshold: model.threshold, deficient: p >= model.threshold, imputed, total: model.features.length };
}

/** Full assessment. soil: user-entered soil tests / N rates (any subset). */
export async function assessNitrogen({ planting, scenes, wx, soil = {} }) {
  const { rs, fusion } = await loadModels();
  const stages = stageScenes(planting, scenes);
  const values = {};
  const used = [];
  for (const [stage, st] of Object.entries(stages)) {
    if (!st.scene) continue;
    used.push(stage);
    const b = st.scene;
    for (const [k, feat] of Object.entries(BAND_FEATS)) values[`${feat}_${stage}`] = b[k];
    for (const [k, v] of Object.entries(indices(b))) values[`${k}_${stage}`] = v;
  }
  const wxf = weatherFeatures(planting, wx);
  Object.assign(values, wxf);
  const soilKeys = fusion.features.slice(-9);
  for (const k of soilKeys) if (soil[k] !== '' && soil[k] != null && Number.isFinite(+soil[k])) values[k] = +soil[k];
  const soilGiven = soilKeys.filter((k) => k in values).length;
  return {
    stages, used, values,
    weatherGiven: Object.keys(wxf).length,
    soilGiven,
    rs: used.length ? score(rs, values) : null,
    fusion: used.length ? score(fusion, values) : null,
  };
}
