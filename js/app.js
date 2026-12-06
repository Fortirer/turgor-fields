import { searchScenes, allSceneStats, fieldImage, LAYERS } from './satellite.js';
import { getWeather, summarize, addDays, iso } from './weather.js';
import { stressScore } from './stress.js';
import { assessNitrogen, STAGE_OFFSETS } from './nitrogen.js';

// ---------- storage (browser only; wrapped because storage can be unavailable) ----------
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota / private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
let fields = store.get('tf_fields', []);
const saveFields = () => store.set('tf_fields', fields);

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const today = iso(new Date());
const fmt = (x, d = 2) => (x == null || !Number.isFinite(x) ? '—' : x.toFixed(d));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ringArea(coords) { // m², spherical excess approximation (as in turf.js)
  const R = 6378137, rad = Math.PI / 180;
  let a = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const [x1, y1] = coords[i], [x2, y2] = coords[i + 1];
    a += (x2 - x1) * rad * (2 + Math.sin(y1 * rad) + Math.sin(y2 * rad));
  }
  return Math.abs((a * R * R) / 2);
}
function areaHa(g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.reduce((s, p) => s + ringArea(p[0]) - p.slice(1).reduce((h, r) => h + ringArea(r), 0), 0) / 1e4;
}
function bbox(g) {
  const pts = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).flat(2);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
const center = (g) => { const b = bbox(g); return [(b[1] + b[3]) / 2, (b[0] + b[2]) / 2]; };
function thumb(g) {
  const [x0, y0, x1, y1] = bbox(g), s = 36 / Math.max(x1 - x0, y1 - y0);
  const ring = (g.type === 'Polygon' ? g.coordinates : g.coordinates[0])[0];
  const pts = ring.map(([x, y]) => `${3 + (x - x0) * s},${3 + (y1 - y) * s}`).join(' ');
  return `<svg class="thumb" viewBox="0 0 42 42"><polygon points="${pts}" fill="#e7f2ea" stroke="#2f7d4a" stroke-width="1.5"/></svg>`;
}
function setStatus(msg, { busy = false, err = false } = {}) {
  const el = $('#status');
  el.className = 'status' + (err ? ' err' : '');
  el.innerHTML = msg ? (busy ? '<span class="spin"></span>' : '') + esc(msg) : '';
}

// ---------- map ----------
const map = L.map('map', { zoomControl: true }).setView([-12.6, -55.75], 6);
L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
  maxZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
}).addTo(map);
L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
const fieldLayer = L.featureGroup().addTo(map);
let overlay = null;
let pendingGeom = null;
let drawer = null;

function drawFields(activeId) {
  fieldLayer.clearLayers();
  for (const f of fields) {
    const active = f.id === activeId;
    const lyr = L.geoJSON(f.geometry, {
      style: { color: active ? '#ffffff' : '#ffd166', weight: active ? 3 : 2, fillOpacity: active ? 0 : 0.12 },
    }).bindTooltip(esc(f.name), { sticky: true });
    lyr.on('click', () => openField(f.id));
    fieldLayer.addLayer(lyr);
  }
}

$('#btn-draw').onclick = () => {
  if (drawer) drawer.disable();
  drawer = new L.Draw.Polygon(map, { shapeOptions: { color: '#ffd166' }, allowIntersection: false, showArea: true });
  drawer.enable();
  $('#draw-hint').hidden = false;
};
map.on(L.Draw.Event.CREATED, (e) => {
  $('#draw-hint').hidden = true;
  startNewField(e.layer.toGeoJSON().geometry);
});

$('#file-geojson').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const gj = JSON.parse(await file.text());
    const feats = gj.type === 'FeatureCollection' ? gj.features : gj.type === 'Feature' ? [gj] : [{ geometry: gj }];
    const f = feats.find((x) => x.geometry && /Polygon/.test(x.geometry.type));
    if (!f) throw new Error('No polygon found');
    startNewField(f.geometry, f.properties && (f.properties.name || f.properties.Name));
  } catch (err) {
    alert('Could not read that file as a GeoJSON polygon: ' + err.message);
  }
};

$('#btn-demo').onclick = () => {
  // Centre-pivot field near Sinop, Mato Grosso (soybean region), ~1 km radius.
  const [lat, lon, r] = [-12.6362, -55.7424, 0.0082];
  const ring = Array.from({ length: 41 }, (_, i) => {
    const a = (2 * Math.PI * i) / 40;
    return [+(lon + (r / Math.cos((lat * Math.PI) / 180)) * Math.cos(a)).toFixed(6), +(lat + r * Math.sin(a)).toFixed(6)];
  });
  ring[40] = ring[0];
  const f = { id: crypto.randomUUID(), name: 'Demo pivot — Sinop (MT)', crop: 'soybean', planting: `${today.slice(0, 4) - (today.slice(5, 7) < '10' ? 1 : 0)}-10-15`,
    geometry: { type: 'Polygon', coordinates: [ring] }, soil: {} };
  f.areaHa = areaHa(f.geometry);
  fields.push(f);
  saveFields();
  openField(f.id);
};

// ---------- views ----------
function show(view) {
  for (const v of ['list', 'new', 'field']) $(`#view-${v}`).hidden = v !== view;
}

function renderList() {
  show('list');
  drawFields(null);
  clearOverlay();
  $('#empty-list').hidden = fields.length > 0;
  $('#field-list').innerHTML = fields.map((f) => `
    <li data-id="${f.id}">${thumb(f.geometry)}
      <div><strong>${esc(f.name)}</strong>
      <div class="meta">${esc(cropName(f.crop))} · ${fmt(f.areaHa, 1)} ha · planted ${esc(f.planting)}</div></div>
    </li>`).join('');
  $$('#field-list li').forEach((li) => (li.onclick = () => openField(li.dataset.id)));
  if (fields.length) map.fitBounds(fieldLayer.getBounds(), { maxZoom: 14, padding: [30, 30] });
}
const cropName = (c) => ({ soybean: 'Soybean', corn: 'Corn', other: 'Other crop' }[c] || c);

function startNewField(geometry, name) {
  pendingGeom = geometry;
  show('new');
  const form = $('#form-new');
  form.reset();
  if (name) form.name.value = name;
  form.planting.value = addDays(today, -60);
  $('#new-area').textContent = `Area: ${fmt(areaHa(geometry), 1)} ha`;
  clearOverlay();
  fieldLayer.clearLayers();
  fieldLayer.addLayer(L.geoJSON(geometry, { style: { color: '#ffd166' } }));
  map.fitBounds(fieldLayer.getBounds(), { padding: [40, 40] });
}
$('#btn-cancel-new').onclick = () => { pendingGeom = null; renderList(); };
$('#form-new').onsubmit = (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const f = { id: crypto.randomUUID(), name: fd.get('name'), crop: fd.get('crop'), planting: fd.get('planting'), geometry: pendingGeom, soil: {} };
  f.areaHa = areaHa(f.geometry);
  fields.push(f);
  saveFields();
  openField(f.id);
};

// ---------- field detail ----------
let current = null; // { field, scenes, wx }
let charts = {};
let layerName = 'NDVI';

function clearOverlay() { if (overlay) { map.removeLayer(overlay); overlay = null; } }

async function openField(id) {
  const field = fields.find((f) => f.id === id);
  if (!field) return renderList();
  current = { field, scenes: [], wx: [] };
  show('field');
  drawFields(id);
  clearOverlay();
  map.fitBounds(L.geoJSON(field.geometry).getBounds(), { padding: [40, 40] });
  $('#f-name').textContent = field.name;
  $('#f-meta').textContent = `${cropName(field.crop)} · ${fmt(field.areaHa, 1)} ha · planted ${field.planting}`;
  selectTab('overview');
  ['score-card', 'kpis', 'wx-kpis', 'n-result', 'zones-text', 'legend'].forEach((x) => ($('#' + x).innerHTML = ''));
  $('#sel-scene').innerHTML = '';
  Object.values(charts).forEach((c) => c.destroy());
  charts = {};
  const form = $('#form-soil');
  form.reset();
  for (const [k, v] of Object.entries(field.soil || {})) if (form[k]) form[k].value = v;

  const start = addDays(field.planting, -20);
  const end = [addDays(field.planting, 200), today].sort()[0];
  const [lat, lon] = center(field.geometry);
  try {
    setStatus('Loading weather and searching Sentinel‑2 scenes…', { busy: true });
    const [scenes, wx] = await Promise.all([
      searchScenes(field.geometry, start, end),
      getWeather(lat, lon, start).catch((e) => { console.warn('weather', e); return []; }),
    ]);
    if (current?.field.id !== id) return;
    current.wx = wx;
    renderWeather();
    // reuse cached per-scene stats
    const cacheKey = `tf_stats_${id}`;
    const cache = store.get(cacheKey, {});
    const todo = scenes.filter((s) => !cache[s.id]);
    if (todo.length) {
      const res = await allSceneStats(todo, field.geometry, (d, n) => setStatus(`Analysing ${n} satellite scenes over your field… ${d}/${n}`, { busy: true }));
      for (const r of res) if (!r.error) cache[r.id] = r;
      store.set(cacheKey, cache);
    }
    if (current?.field.id !== id) return;
    current.scenes = scenes.map((s) => cache[s.id] || { ...s, clear: false });
    const nClear = current.scenes.filter((s) => s.clear).length;
    setStatus(`${scenes.length} Sentinel‑2 scenes since ${start} · ${nClear} cloud‑free over the field`);
    renderOverview();
    renderSceneSelect();
    renderNitrogen();
  } catch (e) {
    console.error(e);
    setStatus('Could not load satellite data: ' + e.message, { err: true });
  }
}

function selectTab(name) {
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  if (name === 'satellite' && current?.scenes.length) showSceneLayer();
}
$$('.tabs button').forEach((b) => (b.onclick = () => selectTab(b.dataset.tab)));
$('#btn-back').onclick = () => { current = null; renderList(); };

function kpi(v, l) { return `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`; }

function renderOverview() {
  const { scenes, wx } = current;
  const clear = scenes.filter((s) => s.clear);
  const latest = clear[clear.length - 1];
  const wx30 = summarize(wx, addDays(today, -30), today);
  if (wx30.days) {
    const s = stressScore({ wx30, latest });
    $('#score-card').style.background = s.color;
    $('#score-card').innerHTML = `
      <div class="lab">Turgor stress score (drought + heat)</div>
      <div class="big">${s.score}<span style="font-size:16px">/100 · ${s.level}</span></div>
      <div class="parts">${s.parts.map((p) => `<span class="chip" title="${esc(p.label)}">${esc(p.label)}: ${esc(p.detail)}</span>`).join('')}</div>
      <p>MVP heuristic over the last 30 days${s.canopyUsed ? '' : ' (no crop canopy detected yet, so weather only)'}. To be replaced by the calibrated soybean stress index.</p>`;
  } else {
    $('#score-card').style.background = '#66736a';
    $('#score-card').innerHTML = '<div class="lab">Weather data unavailable — stress score needs Open‑Meteo.</div>';
  }
  $('#kpis').innerHTML = latest
    ? kpi(fmt(latest.NDVI), `NDVI · ${latest.date}`) + kpi(fmt(latest.NDRE), 'NDRE (chlorophyll)') + kpi(fmt(latest.NDMI), 'NDMI (canopy water)')
    : kpi('—', 'No cloud‑free image yet') + kpi(scenes.length, 'scenes found') + kpi('', '');

  charts.ts?.destroy();
  charts.ts = new Chart($('#chart-ts'), {
    type: 'line',
    data: {
      labels: clear.map((s) => s.date.slice(5)),
      datasets: [
        { label: 'NDVI', data: clear.map((s) => s.NDVI), borderColor: '#2f7d4a', backgroundColor: '#2f7d4a', tension: 0.3 },
        { label: 'NDRE', data: clear.map((s) => s.NDRE), borderColor: '#8e44ad', backgroundColor: '#8e44ad', tension: 0.3 },
        { label: 'NDMI', data: clear.map((s) => s.NDMI), borderColor: '#2c6fbb', backgroundColor: '#2c6fbb', tension: 0.3 },
      ],
    },
    options: { plugins: { legend: { labels: { boxWidth: 10 } } }, scales: { y: { min: -0.3, max: 1 } }, interaction: { mode: 'index', intersect: false } },
  });
}

function renderSceneSelect() {
  const showCloudy = $('#chk-cloudy').checked;
  const list = current.scenes.filter((s) => (showCloudy ? !s.error : s.clear)).slice().reverse();
  $('#sel-scene').innerHTML = list.map((s) =>
    `<option value="${s.id}">${s.date} · ${s.clear ? 'clear' : `${Math.round((s.cloud ?? 1) * 100)}% cloud over field`}${s.NDVI != null ? ` · NDVI ${fmt(s.NDVI)}` : ''}</option>`).join('');
  if (!$('#tab-satellite').hidden) showSceneLayer();
}
$('#chk-cloudy').onchange = renderSceneSelect;
$('#sel-scene').onchange = showSceneLayer;
$$('#seg-layer button').forEach((b) => (b.onclick = () => {
  layerName = b.dataset.layer;
  $$('#seg-layer button').forEach((x) => x.classList.toggle('active', x === b));
  showSceneLayer();
}));

const CMAPS = { rdylgn: '#a50026,#f46d43,#fee08b,#d9ef8b,#66bd63,#006837', rdylbu: '#a50026,#f46d43,#fee090,#e0f3f8,#74add1,#313695' };

let layerReq = 0;
async function showSceneLayer() {
  const scene = current?.scenes.find((s) => s.id === $('#sel-scene').value);
  if (!scene) return;
  const req = ++layerReq;
  const L_ = LAYERS[layerName];
  $('#legend').style.background = L_ ? `linear-gradient(90deg, ${CMAPS[L_.cmap]})` : 'none';
  $('#legend').innerHTML = L_ ? `<span style="left:0">${L_.min}</span><span style="right:0">${L_.max}</span>` : '';
  setStatus(`Rendering ${layerName} for ${scene.date}…`, { busy: true });
  try {
    const url = await fieldImage(scene, current.field.geometry, layerName);
    if (req !== layerReq) return;
    clearOverlay();
    const b = bbox(current.field.geometry);
    overlay = L.imageOverlay(url, [[b[1], b[0]], [b[3], b[2]]], { opacity: 1, interactive: false }).addTo(map);
    setStatus(`${layerName} · ${scene.date} · Sentinel‑2 ${scene.tile || ''}`);
  } catch (e) {
    setStatus('Could not render image: ' + e.message, { err: true });
  }
  renderHistogram(scene);
}

function renderHistogram(scene) {
  charts.hist?.destroy();
  const key = layerName === 'RGB' ? 'NDVI' : layerName;
  const h = scene.hist?.[key];
  if (!h) { $('#zones-text').textContent = ''; return; }
  const [counts, edges] = h;
  const total = counts.reduce((a, b) => a + b, 0);
  const mids = counts.map((_, i) => (edges[i] + edges[i + 1]) / 2);
  charts.hist = new Chart($('#chart-hist'), {
    type: 'bar',
    data: { labels: mids.map((m) => m.toFixed(2)), datasets: [{ label: `% of field (${key})`, data: counts.map((c) => (100 * c) / total), backgroundColor: '#2f7d4a' }] },
    options: { animation: false, plugins: { legend: { display: false } }, scales: { y: { title: { display: true, text: '% of field' } } } },
  });
  // Simple vigor zones relative to the field mean (OneSoil-style "productivity zones" proxy)
  const mean = scene[key];
  let low = 0, high = 0;
  counts.forEach((c, i) => { if (mids[i] < mean - 0.1) low += c; else if (mids[i] > mean + 0.1) high += c; });
  $('#zones-text').textContent = `Field mean ${key} ${fmt(mean)}. About ${Math.round((100 * low) / total)}% of the field is clearly below the mean (>0.1 lower) and ${Math.round((100 * high) / total)}% clearly above — candidates for scouting and variable‑rate zones.`;
}

function renderWeather() {
  const { wx, field } = current;
  if (!wx.length) { $('#wx-kpis').innerHTML = kpi('—', 'Weather unavailable'); return; }
  const season = summarize(wx, field.planting, today);
  const w30 = summarize(wx, addDays(today, -30), today);
  $('#wx-kpis').innerHTML =
    kpi(`${fmt(season.rain, 0)} mm`, 'Rain since planting') + kpi(`${fmt(season.balance, 0)} mm`, 'Rain − ET₀ since planting') + kpi(season.heatDays, 'Days ≥35 °C since planting') +
    kpi(`${fmt(w30.rain, 0)} mm`, 'Rain, last 30 d') + kpi(w30.maxDrySpell + ' d', 'Longest dry spell, 30 d') + kpi(`${fmt(w30.tmaxMean, 1)} °C`, 'Mean Tmax, 30 d');
  const rows = wx.filter((r) => r.date >= addDays(today, -75));
  charts.wx?.destroy();
  charts.wx = new Chart($('#chart-wx'), {
    data: {
      labels: rows.map((r) => r.date.slice(5)),
      datasets: [
        { type: 'bar', label: 'Rain (mm)', data: rows.map((r) => r.rain), backgroundColor: rows.map((r) => (r.forecast ? '#9cc3ea' : '#2c6fbb')), yAxisID: 'y1' },
        { type: 'line', label: 'Tmax (°C)', data: rows.map((r) => r.tmax), borderColor: '#d35400', pointRadius: 0, tension: 0.3, yAxisID: 'y' },
        { type: 'line', label: '35 °C', data: rows.map(() => 35), borderColor: '#c0392b', borderDash: [5, 4], pointRadius: 0, yAxisID: 'y' },
      ],
    },
    options: { plugins: { legend: { labels: { boxWidth: 10 } } }, scales: { y: { position: 'left', title: { display: true, text: '°C' } }, y1: { position: 'right', grid: { display: false }, title: { display: true, text: 'mm' } } } },
  });
}

async function renderNitrogen() {
  const { field, scenes, wx } = current;
  const box = $('#n-result');
  if (field.crop !== 'corn') {
    box.innerHTML = `<div class="warn">The nitrogen model is trained for <b>corn</b>. Soybean fixes most of its own N, so for soybean fields use the NDRE trend in Overview to spot chlorophyll problems (often nodulation, K or S issues). Change the crop to corn to run the model.</div>`;
    return;
  }
  const v6 = addDays(field.planting, STAGE_OFFSETS.V6);
  if (today < v6) {
    box.innerHTML = `<div class="warn">Too early: the first assessment is at ~V6 (${v6}, 30 days after planting).</div>`;
    return;
  }
  try {
    const r = await assessNitrogen({ planting: field.planting, scenes, wx, soil: field.soil || {} });
    const stageRows = Object.entries(r.stages).map(([st, s]) =>
      `<tr><td>${st}</td><td>~${s.target}</td><td>${s.scene ? `${s.scene.date} (NDRE ${fmt(s.scene.NDRE)})` : '<i>no clear image</i>'}</td></tr>`).join('');
    if (!r.used.length) {
      box.innerHTML = `<div class="warn">No cloud‑free Sentinel‑2 image within ±6 days of V6–V10 yet.</div><div class="n-card"><table>${stageRows}</table></div>`;
      return;
    }
    const best = r.soilGiven >= 3 && r.weatherGiven >= 6 ? r.fusion : r.rs;
    const which = best === r.fusion ? 'Satellite + soil & weather model' : 'Satellite‑only model';
    box.innerHTML = `
      <div class="n-card ${best.deficient ? 'def' : 'ok'}">
        <div>${which}</div>
        <div class="prob">${Math.round(best.p * 100)}% <span style="font-size:15px">${best.deficient ? 'likely N‑deficient → scout / consider rescue N' : 'likely N‑sufficient'}</span></div>
        <div class="hint">Decision threshold ${Math.round(best.threshold * 100)}% (recall‑weighted). Stages with imagery: ${r.used.join(', ')}.</div>
        <table><tr><td><b>Stage</b></td><td><b>Target date</b></td><td><b>Image used</b></td></tr>${stageRows}</table>
        <div class="hint" style="margin-top:6px">Satellite‑only: ${Math.round(r.rs.p * 100)}% · Fusion: ${Math.round(r.fusion.p * 100)}% (${r.soilGiven}/9 soil inputs, ${r.weatherGiven}/6 weather inputs; missing inputs use training means)</div>
      </div>
      <div class="warn">Prototype use only. Trained on 7 US Midwest trials (2016) with Sentinel‑2 L1C; here we feed L2A surface reflectance, and held‑out skill was modest for satellite‑only (AUC 0.63) and strong only with soil tests (AUC ≈ 0.90). Validate locally before any recommendation.</div>`;
  } catch (e) {
    box.innerHTML = `<div class="warn">Nitrogen model failed: ${esc(e.message)}</div>`;
  }
}

$('#form-soil').onsubmit = (e) => {
  e.preventDefault();
  const soil = {};
  for (const [k, v] of new FormData(e.target)) if (v !== '') soil[k] = +v;
  current.field.soil = soil;
  saveFields();
  renderNitrogen();
};

$('#btn-delete').onclick = () => {
  if (!current || !confirm(`Delete "${current.field.name}"?`)) return;
  fields = fields.filter((f) => f.id !== current.field.id);
  store.del(`tf_stats_${current.field.id}`);
  saveFields();
  current = null;
  renderList();
};
$('#btn-export').onclick = () => {
  const f = current.field;
  const gj = { type: 'Feature', properties: { name: f.name, crop: f.crop, planting: f.planting, area_ha: +f.areaHa.toFixed(2) }, geometry: f.geometry };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(gj, null, 1)], { type: 'application/geo+json' }));
  a.download = `${f.name.replace(/[^\w\- ]+/g, '').trim() || 'field'}.geojson`;
  a.click();
};

renderList();
