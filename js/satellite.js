// Sentinel-2 L2A access through Microsoft Planetary Computer (no API key needed).
// STAC search finds scenes; the titiler "data" API computes field statistics and
// renders field-clipped index images on the fly.

const STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const DATA = 'https://planetarycomputer.microsoft.com/api/data/v1';
const COLLECTION = 'sentinel-2-l2a';

// Processing baseline >= 04.00 (from 25 Jan 2022) adds a +1000 DN offset to L2A reflectance.
const offsetFor = (scene) => (parseFloat(scene.baseline || '0') >= 4 ? 1000 : 0);

export const LAYERS = {
  NDVI: { label: 'NDVI', min: 0.1, max: 0.9, cmap: 'rdylgn', expr: (o) => `(B08-B04)/(B08+B04-${2 * o})` },
  NDRE: { label: 'NDRE', min: 0.05, max: 0.55, cmap: 'rdylgn', expr: (o) => `(B08-B05)/(B08+B05-${2 * o})` },
  NDMI: { label: 'NDMI', min: -0.2, max: 0.5, cmap: 'rdylbu', expr: (o) => `(B08-B11)/(B08+B11-${2 * o})` },
};
// Scene classification (SCL): 3 cloud shadow, 8/9 cloud, 10 cirrus; 0 no data.
const CLOUD_EXPR = 'where((SCL==3)|(SCL==8)|(SCL==9)|(SCL==10),1,0)';
const NODATA_EXPR = 'where(SCL==0,1,0)';
const BANDS = { blue: 'B02', green: 'B03', red: 'B04', rededge: 'B05', nir: 'B08' };
// Red-edge chlorophyll index (Gitelson; Clevers & Gitelson 2013) on canopy pixels only
// (NDVI > 0.6), scaled /10 so it shares the [-1, 1] histogram range; -2 = masked out.
const CIRE_EXPR = (o) => `where((B08-B04)/(B08+B04-${2 * o})>0.6,((B08-${o})/(B05-${o})-1)/10,-2)`;
export const HIST = { bins: 100, min: -1, max: 1 };

function feature(geometry) {
  return { type: 'Feature', properties: {}, geometry };
}

async function postJSON(url, body, { signal } = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}

/** All Sentinel-2 scenes intersecting the field between two dates (one per day, lowest cloud). */
export async function searchScenes(geometry, start, end, maxCloud = 70) {
  let body = {
    collections: [COLLECTION],
    intersects: geometry,
    datetime: `${start}T00:00:00Z/${end}T23:59:59Z`,
    query: { 'eo:cloud_cover': { lt: maxCloud } },
    sortby: [{ field: 'datetime', direction: 'asc' }],
    limit: 100,
    fields: {
      include: ['id', 'properties.datetime', 'properties.eo:cloud_cover', 'properties.s2:processing_baseline', 'properties.s2:mgrs_tile'],
      exclude: ['assets', 'links'],
    },
  };
  const feats = [];
  for (let page = 0; page < 10 && body; page++) {
    const d = await (await postJSON(STAC, body)).json();
    feats.push(...d.features);
    const next = (d.links || []).find((l) => l.rel === 'next');
    body = next && next.body ? next.body : null;
  }
  const byDay = new Map();
  for (const f of feats) {
    const s = {
      id: f.id,
      date: f.properties.datetime.slice(0, 10),
      cloud: f.properties['eo:cloud_cover'],
      baseline: f.properties['s2:processing_baseline'],
      tile: f.properties['s2:mgrs_tile'],
    };
    const prev = byDay.get(s.date);
    if (!prev || s.cloud < prev.cloud) byDay.set(s.date, s);
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Field-mean indices, band reflectances and cloud fraction for one scene (single request). */
export async function sceneStats(scene, geometry) {
  const o = offsetFor(scene);
  const exprs = {
    NDVI: LAYERS.NDVI.expr(o),
    NDRE: LAYERS.NDRE.expr(o),
    NDMI: LAYERS.NDMI.expr(o),
    cloud: CLOUD_EXPR,
    nodata: NODATA_EXPR,
    cire10: CIRE_EXPR(o),
  };
  for (const [k, b] of Object.entries(BANDS)) exprs[k] = `(${b}-${o})/10000`;
  const keys = Object.keys(exprs);
  const qs = new URLSearchParams({
    collection: COLLECTION,
    item: scene.id,
    expression: keys.map((k) => exprs[k]).join(';'),
    asset_as_band: 'true',
    max_size: '512',
    histogram_bins: String(HIST.bins),
    histogram_range: `${HIST.min},${HIST.max}`,
  });
  const d = await (await postJSON(`${DATA}/item/statistics?${qs}`, feature(geometry))).json();
  const stats = (d.properties || d).statistics || d;
  const vals = Object.values(stats);
  const out = { ...scene, hist: {} };
  keys.forEach((k, i) => {
    const s = stats[exprs[k]] || vals[i];
    out[k] = s ? s.mean : null;
    if (s && ['NDVI', 'NDRE', 'NDMI', 'cire10'].includes(k)) out.hist[k] = s.histogram;
  });
  out.CIre = cireSummary(out.hist.cire10);
  delete out.cire10;
  out.clear = out.cloud != null && out.cloud < 0.1 && (out.nodata ?? 0) < 0.2 && out.NDVI != null;
  return out;
}

/** Run sceneStats over many scenes with limited concurrency. */
export async function allSceneStats(scenes, geometry, onProgress = () => {}, concurrency = 4) {
  const results = new Array(scenes.length);
  let next = 0, done = 0;
  async function worker() {
    while (next < scenes.length) {
      const i = next++;
      try {
        results[i] = await sceneStats(scenes[i], geometry);
      } catch (e) {
        results[i] = { ...scenes[i], error: String(e), clear: false };
      }
      onProgress(++done, scenes.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

/** Field-clipped PNG for an index layer or true color. Returns an object URL. */
export async function fieldImage(scene, geometry, layer = 'NDVI') {
  const qs = new URLSearchParams({ collection: COLLECTION, item: scene.id, max_size: '1024' });
  if (layer === 'RGB') {
    qs.set('assets', 'visual');
  } else {
    const L = LAYERS[layer];
    qs.set('expression', L.expr(offsetFor(scene)));
    qs.set('asset_as_band', 'true');
    qs.set('rescale', `${L.min},${L.max}`);
    qs.set('colormap_name', L.cmap);
  }
  const r = await postJSON(`${DATA}/item/feature.png?${qs}`, feature(geometry));
  return URL.createObjectURL(await r.blob());
}

/** Canopy red-edge chlorophyll index summary from the masked histogram:
 *  field mean, in-field reference (95th percentile = "virtual reference strip")
 *  and the share of canopy area with a sufficiency index < 0.90.
 *  The 0.90 threshold (Holland & Schepers 2013) was derived for NDRE-type indices,
 *  so SI is computed on the NDRE-equivalent scale: NDRE = CI / (CI + 2). */
const ndreEq = (ci) => ci / (ci + 2);
export function cireSummary(h) {
  if (!h) return null;
  const [counts, edges] = h;
  const bins = counts.map((c, i) => ({ c, v: ((edges[i] + edges[i + 1]) / 2) * 10 })).filter((b) => b.v > 0 && b.c > 0);
  const n = bins.reduce((a, b) => a + b.c, 0);
  if (n < 20) return null;
  const pct = (q) => { let acc = 0; for (const b of bins) { acc += b.c; if (acc >= q * n) return b.v; } return bins[bins.length - 1].v; };
  const mean = bins.reduce((a, b) => a + b.c * b.v, 0) / n;
  const ref = pct(0.95);
  const t = 0.9 * ndreEq(ref);
  const ciCut = (2 * t) / (1 - t); // CI value whose NDRE-equivalent is 90% of the reference
  const below = bins.filter((b) => b.v < ciCut).reduce((a, b) => a + b.c, 0) / n;
  return { mean, p50: pct(0.5), ref, si: ndreEq(mean) / ndreEq(ref), below90: below, ciCut, pixels: n };
}
