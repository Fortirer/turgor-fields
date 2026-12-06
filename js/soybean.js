// Soybean nitrogen / biological N fixation (BNF) status — literature-calibrated MVP.
//
// Soybean takes most of its N from BNF, so a "low N" signal usually means the nodules
// are not working (poor inoculation or nodulation, drought, waterlogging, heat, acidity)
// or another nutrient (S, K) is short. Fertilizer N rarely pays: across 207 US
// environments, 93% of site-specific N-rate responses were not significant
// (Mourtzinis et al. 2018, Field Crops Res. 215:74-82), and N fertilizer cuts BNF by
// ~44% in field trials (Santachiara et al. 2019, Field Crops Res. 240:106-115).
// The module therefore points to WHERE and WHY to scout, not how much N to apply.
//
// Evidence used:
//  * Canopy chlorophyll: red-edge chlorophyll index CIre = NIR/RE - 1 is a linear
//    estimator of canopy chlorophyll and N content (Clevers & Gitelson 2013, IJAEOG 23:344).
//    Compared with an in-field reference (95th percentile of canopy pixels), in the
//    spirit of the virtual-reference sufficiency index (SI < 0.90 = deficient zone,
//    Holland & Schepers 2013, Precision Agric. 14:71).
//  * Critical N dilution curve for soybean from non-nodulating genotypes:
//    %Nc = 5.0 * W^-0.38 (W = shoot biomass, Mg/ha); nodulating crops follow
//    %N = 4.9 * W^-0.26 (Soybean critical N dilution curve using non-nodulating genotypes, 2025).
//    NNI = %N / %Nc; NNI < 1 = N-limited. Divito et al. (2016, Field Crops Res. 186:1-9)
//    found the soybean curve is attenuated and stable across maturity groups and sowing dates.
//  * BNF is very sensitive to drought (Purcell et al. 2004; Santachiara et al. 2019),
//    waterlogging (30-50% losses in nodule number and weight; review in Plant and Soil)
//    and high temperature (nitrogenase activity falls as temperature rises).

import { summarize, addDays, iso } from './weather.js';

export const CRITICAL = { a: 5.0, b: 0.38, minW: 1.0 };      // critical curve (non-nodulating)
export const NODULATING = { a: 4.9, b: 0.26 };              // typical nodulating crop
const DAY = 86400000;

/** Approximate soybean phase from days after planting (tropical/subtropical MG 6-8). */
export function phase(dap) {
  if (dap < 0) return { key: 'pre', label: 'Not planted yet' };
  if (dap < 21) return { key: 'early', label: 'Emergence – V3 (nodules forming)' };
  if (dap < 45) return { key: 'veg', label: 'Vegetative (≈V4–R1), BNF ramping up' };
  if (dap < 75) return { key: 'r1r4', label: 'Flowering – pod set (≈R1–R4)' };
  if (dap < 100) return { key: 'r5', label: 'Seed fill (≈R5–R6), peak N demand' };
  return { key: 'late', label: 'Maturation (≈R7+)' };
}

/** NNI from a plant sample (shoot biomass Mg/ha and %N). */
export function nni(biomassMgHa, nPct) {
  if (!(biomassMgHa > 0) || !(nPct > 0)) return null;
  const W = Math.max(biomassMgHa, CRITICAL.minW);
  const nc = CRITICAL.a * W ** -CRITICAL.b;
  const nod = NODULATING.a * W ** -NODULATING.b;
  return { nni: nPct / nc, nc, nodulatingRef: nod, W };
}

/** Weather-based BNF risk over the last 21 observed days. */
export function bnfWeatherRisk(wx, today = iso(new Date())) {
  const from = addDays(today, -21);
  const w = wx.filter((r) => r.date >= from && r.date <= today && !r.forecast && r.tmax != null);
  if (!w.length) return null;
  const s = summarize(wx, from, today);
  let wet3 = 0;
  for (let i = 0; i < w.length; i++) wet3 = Math.max(wet3, w.slice(Math.max(0, i - 2), i + 1).reduce((a, r) => a + (r.rain || 0), 0));
  const risks = [];
  if (s.balance < -60 || s.maxDrySpell >= 10) risks.push({ key: 'drought', text: `Dry spell / water deficit (rain − ET₀ ${s.balance.toFixed(0)} mm, longest dry spell ${s.maxDrySpell} d) — BNF is among the first processes to drop under drought.` });
  if (wet3 >= 100) risks.push({ key: 'waterlog', text: `${wet3.toFixed(0)} mm of rain in 3 days — waterlogged spots can lose 30–50% of nodule mass.` });
  if (s.heatDays >= 4) risks.push({ key: 'heat', text: `${s.heatDays} days ≥ 35 °C in 3 weeks — nodule activity falls with heat, worse when combined with dry soil.` });
  return { risks, wet3, ...s };
}

/** Full soybean assessment. sample = { biomass, nPct } optional. */
export function assessSoybean({ planting, scenes, wx, sample = {} }) {
  const today = iso(new Date());
  const dap = Math.round((new Date(today) - new Date(planting)) / DAY);
  const ph = phase(dap);
  const clear = scenes.filter((s) => s.clear && s.CIre);
  const canopy = clear.filter((s) => s.NDVI > 0.6);
  const latest = canopy[canopy.length - 1] || null;
  const prev = canopy.length > 1 ? canopy[canopy.length - 2] : null;
  const findings = [];
  let points = 0;

  // 1) in-field chlorophyll variability
  if (latest) {
    const c = latest.CIre;
    if (c.below90 >= 0.25) { points += 2; findings.push(`${Math.round(c.below90 * 100)}% of the canopy has a chlorophyll sufficiency index below 0.90 vs. the field's best areas (CIre under ${c.ciCut.toFixed(1)}; reference ${c.ref.toFixed(1)}) — map these zones and scout them.`); }
    else if (c.below90 >= 0.10) { points += 1; findings.push(`${Math.round(c.below90 * 100)}% of the canopy has lower chlorophyll than the field reference — small zones worth a look.`); }
    else findings.push(`Chlorophyll is uniform: only ${Math.round(c.below90 * 100)}% of the canopy has a sufficiency index below 0.90.`);
  }
  // 2) temporal chlorophyll drop with a stable canopy
  let trend = null;
  if (latest && prev && (new Date(latest.date) - new Date(prev.date)) / DAY <= 25) {
    const dCI = latest.CIre.mean / prev.CIre.mean - 1;
    const dNDVI = latest.NDVI - prev.NDVI;
    trend = { dCI, dNDVI, from: prev.date, to: latest.date };
    if (dCI <= -0.15 && dNDVI > -0.05 && ph.key !== 'late') { points += 2; findings.push(`Canopy chlorophyll fell ${Math.round(-dCI * 100)}% between ${prev.date} and ${latest.date} while canopy size held — typical of N/BNF or sulfur stress, not of senescence.`); }
  }
  // 3) weather risk to BNF
  const wr = bnfWeatherRisk(wx, today);
  if (wr) for (const r of wr.risks) { points += 1; findings.push(r.text); }
  // 4) plant sample (most reliable)
  const s = nni(+sample.biomass, +sample.nPct);
  if (s) {
    if (s.nni < 0.9) { points += 3; findings.push(`Plant sample NNI = ${s.nni.toFixed(2)} (critical %N ${s.nc.toFixed(2)}% at ${s.W.toFixed(1)} Mg/ha) — the crop is N-limited.`); }
    else if (s.nni < 1) { points += 1; findings.push(`Plant sample NNI = ${s.nni.toFixed(2)} — slightly below the critical curve.`); }
    else findings.push(`Plant sample NNI = ${s.nni.toFixed(2)} — N sufficient.`);
  }
  if (ph.key === 'early') findings.push('Early pale leaves are common before nodules start fixing (≈V2–V3, the "N gap"); re-check after V4 before acting.');

  const status = !latest && !s ? 'nodata' : points >= 4 ? 'scout' : points >= 2 ? 'watch' : 'ok';
  return { dap, phase: ph, latest, prev, trend, weather: wr, sample: s, findings, points, status, nCanopyScenes: canopy.length };
}

export const ACTIONS = [
  'Dig 10 plants in a low-chlorophyll zone and 10 in a good zone: count nodules on the taproot and cut them open — pink/red inside = fixing; white, green or brown = not fixing.',
  'Check the history: inoculant used, seed treatment compatibility, first soybean in the area, soil pH/liming, recent waterlogging or dry spells.',
  'Rule out look-alikes: sulfur and potassium deficiency, herbicide injury, disease, compaction — a leaf tissue test (N, S, K) settles it.',
  'Avoid blanket N fertilizer: it rarely raises yield and suppresses nodule fixation; use it only where nodulation has clearly failed, as a local agronomist advises.',
];
