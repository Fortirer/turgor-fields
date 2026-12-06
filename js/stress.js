// Turgor stress score (MVP heuristic, 0-100).
// Transparent placeholder for the soybean drought/heat stress index in
// Fortirer/soy-stress-index: combines a 30-day water balance, heat days,
// the longest dry spell and canopy water (NDMI) from the latest clear image.

const clamp01 = (x) => Math.max(0, Math.min(1, x));

export function stressScore({ wx30, latest }) {
  const parts = [];
  parts.push({ key: 'water', label: 'Water deficit (30 d)', w: 0.3,
    v: clamp01(-wx30.balance / 120), detail: `${wx30.balance.toFixed(0)} mm rain − ET₀` });
  parts.push({ key: 'heat', label: 'Heat days ≥35 °C (30 d)', w: 0.25,
    v: clamp01(wx30.heatDays / 10), detail: `${wx30.heatDays} days` });
  parts.push({ key: 'dry', label: 'Longest dry spell', w: 0.15,
    v: clamp01((wx30.maxDrySpell - 7) / 14), detail: `${wx30.maxDrySpell} days` });
  // Canopy water only counts when there is a canopy (NDVI > 0.4).
  if (latest && latest.NDVI > 0.4 && latest.NDMI != null) {
    parts.push({ key: 'canopy', label: 'Low canopy water (NDMI)', w: 0.3,
      v: clamp01((0.3 - latest.NDMI) / 0.35), detail: `NDMI ${latest.NDMI.toFixed(2)} on ${latest.date}` });
  }
  const wsum = parts.reduce((a, p) => a + p.w, 0);
  const score = Math.round((100 * parts.reduce((a, p) => a + p.w * p.v, 0)) / wsum);
  const level = score < 25 ? ['Low', '#2f7d4a'] : score < 50 ? ['Moderate', '#c98a12'] : score < 75 ? ['High', '#d35400'] : ['Severe', '#c0392b'];
  return { score, level: level[0], color: level[1], parts, canopyUsed: parts.some((p) => p.key === 'canopy') };
}
