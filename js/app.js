import { searchScenes, allSceneStats, fieldImage, LAYERS } from './satellite.js';
import { getWeather, summarize, addDays, iso } from './weather.js';
import { stressScore } from './stress.js';
import { assessNitrogen, STAGE_OFFSETS } from './nitrogen.js';
import { assessSoybean, ACTIONS } from './soybean.js';
import { loadSoyModel, scoreSoy } from './soymodel.js';
import { CATEGORIES, saveNote, deleteNote, notesFor, deleteNotesFor, compressPhoto, currentPosition, noduleReading, notesToGeoJSON, notesToTrainingCSV } from './scout.js';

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
let pickMode = false;
let pendingGeom = null;
let drawer = null;

function drawFields(activeId) {
  fieldLayer.clearLayers();
  for (const f of fields) {
    const active = f.id === activeId;
    const lyr = L.geoJSON(f.geometry, {
      style: { color: active ? '#ffffff' : '#ffd166', weight: active ? 3 : 2, fillOpacity: active ? 0 : 0.12 },
    }).bindTooltip(esc(f.name), { sticky: true });
    lyr.on('click', () => { if (pickMode || current?.field.id === f.id) return; openField(f.id); });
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
      <div><strong>${esc(f.name)}</strong>${f.alerts?.length ? `<span class="badge">${f.alerts.length} alert${f.alerts.length > 1 ? 's' : ''}</span>` : ''}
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
  renderAlerts(field.alerts || []);
  closeNoteForm();
  renderScout();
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
    const cacheKey = `tf_stats_v2_${id}`;
    const cache = store.get(cacheKey, {});
    const wxKey = `tf_wx_${id}`;
    let scenes, wx, offline = false;
    try {
      [scenes, wx] = await Promise.all([
        searchScenes(field.geometry, start, end),
        getWeather(lat, lon, start).catch((e) => { console.warn('weather', e); return store.get(wxKey, []); }),
      ]);
      if (wx.length) store.set(wxKey, wx);
    } catch (e) {
      // Offline (or service down): fall back to what this device saved last time.
      offline = true;
      scenes = Object.values(cache).sort((a, b) => a.date.localeCompare(b.date));
      wx = store.get(wxKey, []);
      if (!scenes.length) throw e;
    }
    if (current?.field.id !== id) return;
    current.wx = wx;
    renderWeather();
    const todo = offline ? [] : scenes.filter((s) => !cache[s.id]);
    if (todo.length) {
      const res = await allSceneStats(todo, field.geometry, (d, n) => setStatus(`Analysing ${n} satellite scenes over your field… ${d}/${n}`, { busy: true }));
      for (const r of res) if (!r.error) cache[r.id] = r;
      store.set(cacheKey, cache);
    }
    if (current?.field.id !== id) return;
    current.scenes = scenes.map((s) => cache[s.id] || { ...s, clear: false });
    const nClear = current.scenes.filter((s) => s.clear).length;
    setStatus(offline ? `Offline — showing ${scenes.length} saved scenes (${nClear} cloud‑free)` : `${scenes.length} Sentinel‑2 scenes since ${start} · ${nClear} cloud‑free over the field`);
    renderOverview();
    renderSceneSelect();
    await renderNitrogen();
    computeAlerts();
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
$('#btn-back').onclick = () => { current = null; noteLayer.clearLayers(); closeNoteForm(); renderList(); };

function kpi(v, l) { return `<div class="kpi"><div class="v">${v}</div><div class="l">${l}</div></div>`; }

function renderOverview() {
  const { scenes, wx } = current;
  const clear = scenes.filter((s) => s.clear);
  const latest = clear[clear.length - 1];
  const wx30 = summarize(wx, addDays(today, -30), today);
  if (wx30.days) {
    const s = stressScore({ wx30, latest });
    current.stress = s;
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
  const [rawC, edges] = h;
  let lo = rawC.findIndex((c) => c > 0), hi = rawC.length - 1 - [...rawC].reverse().findIndex((c) => c > 0);
  if (lo < 0) return;
  const k = Math.max(1, Math.ceil((hi - lo + 1) / 25));
  const counts = [], mids = [];
  for (let i = lo; i <= hi; i += k) {
    counts.push(rawC.slice(i, Math.min(i + k, hi + 1)).reduce((a, b) => a + b, 0));
    mids.push((edges[i] + edges[Math.min(i + k, hi + 1)]) / 2);
  }
  const total = counts.reduce((a, b) => a + b, 0);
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
  const { field } = current;
  $('#soy-sample').hidden = field.crop !== 'soybean';
  $('#corn-soil').hidden = field.crop !== 'corn';
  if (field.crop === 'soybean') return renderSoybeanN();
  $('#n-credit').innerHTML = 'Model: <a href="https://github.com/Ciampitti-Lab/HackIL" target="_blank" rel="noopener">N Scout (Ciampitti Lab, HackIL 2026)</a> — logistic regression trained on 2016 US Midwest corn N‑rate trials (PRNT). Ground truth: Nitrogen Nutrition Index &lt; 1.';
  return renderCornN();
}

async function renderSoybeanN() {
  const { field, scenes, wx } = current;
  const box = $('#n-result');
  const form = $('#form-sample');
  form.biomass.value = field.sample?.biomass ?? '';
  form.nPct.value = field.sample?.nPct ?? '';
  $('#n-credit').innerHTML = 'Literature‑calibrated: soybean critical N dilution curve (non‑nodulating genotypes, 2025; Divito et al. 2016), red‑edge chlorophyll index (Clevers &amp; Gitelson 2013) vs. an in‑field reference, BNF sensitivity to drought, waterlogging and heat (Santachiara et al. 2019), and N‑response evidence (Salvagiotti et al. 2008; Mourtzinis et al. 2018). See README for references.';
  const r = assessSoybean({ planting: field.planting, scenes, wx, sample: field.sample || {} });
  current.soy = r;
  const S = { ok: ['ok', 'N supply / nodulation looks fine', '#2f7d4a'], watch: ['', 'Watch — some signals of N/BNF stress', '#c98a12'], scout: ['def', 'Scout nodules now', '#c0392b'], nodata: ['', 'Not enough canopy imagery yet', '#66736a'] }[r.status];
  let ml = '';
  const model = await loadSoyModel();
  if (model && r.latest) {
    const m = scoreSoy(model, r.latest, r.dap);
    ml = `<div class="hint" style="margin-top:6px"><b>Fine‑tuned soybean model</b> (${model.n_train} samples, CV AUC ${model.cv_auc?.toFixed(2) ?? '—'}): ${Math.round(m.p * 100)}% probability NNI &lt; 1.</div>`;
  }
  const c = r.latest?.CIre;
  box.innerHTML = `
    <div class="n-card ${S[0]}">
      <div>Soybean N & nodule (BNF) status · day ${r.dap} · ${r.phase.label}</div>
      <div class="prob" style="color:${S[2]}">${S[1]}</div>
      ${c ? `<table>
        <tr><td>Latest canopy image</td><td>${r.latest.date}</td></tr>
        <tr><td>Canopy chlorophyll CIre (mean / field reference)</td><td>${c.mean.toFixed(2)} / ${c.ref.toFixed(2)}</td></tr>
        <tr><td>Sufficiency index (NDRE‑equivalent, mean ÷ reference)</td><td>${c.si.toFixed(2)}</td></tr>
        <tr><td>Canopy area with SI &lt; 0.90</td><td>${Math.round(c.below90 * 100)}%</td></tr>
        ${r.trend ? `<tr><td>Chlorophyll change ${r.trend.from} → ${r.trend.to}</td><td>${r.trend.dCI >= 0 ? '+' : ''}${Math.round(r.trend.dCI * 100)}%</td></tr>` : ''}
        ${r.sample ? `<tr><td>Plant sample NNI</td><td>${r.sample.nni.toFixed(2)}</td></tr>` : ''}
      </table>` : `<p class="hint">Needs a cloud‑free image with closed canopy (NDVI &gt; 0.6). ${r.nCanopyScenes} so far.</p>`}
      ${ml}
    </div>
    <h3>Why</h3><ul class="hint">${r.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
    ${r.status !== 'ok' ? `<h3>What to do</h3><ol class="hint">${ACTIONS.map((a) => `<li>${esc(a)}</li>`).join('')}</ol>` : ''}
    <div class="warn">Rule‑based and literature‑calibrated, not yet trained on soybean field data. Satellite chlorophyll cannot tell N from S or K deficiency — confirm in the field. Add a plant sample above for an NNI diagnosis.</div>`;
}

async function renderCornN() {
  const { field, scenes, wx } = current;
  const box = $('#n-result');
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

$('#form-sample').onsubmit = (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  current.field.sample = { biomass: fd.get('biomass') === '' ? null : +fd.get('biomass'), nPct: fd.get('nPct') === '' ? null : +fd.get('nPct') };
  saveFields();
  renderNitrogen();
};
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
  deleteNotesFor(current.field.id).catch(() => {});
  store.del(`tf_stats_${current.field.id}`); store.del(`tf_stats_v2_${current.field.id}`);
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


// ---------- alerts ----------
function computeAlerts() {
  const { field, scenes } = current;
  const alerts = [];
  const clear = scenes.filter((s) => s.clear && s.NDVI != null);
  const [a, b] = clear.slice(-2);
  if (a && b && (new Date(b.date) - new Date(a.date)) / 864e5 <= 25 && a.NDVI - b.NDVI >= 0.08 && a.NDVI > 0.4) {
    alerts.push(`Vigor dropped: field NDVI fell from ${fmt(a.NDVI)} to ${fmt(b.NDVI)} between ${a.date} and ${b.date}.`);
  }
  if (current.stress && current.stress.score >= 50) alerts.push(`Drought/heat stress is ${current.stress.level.toLowerCase()} (${current.stress.score}/100) over the last 30 days.`);
  if (current.soy && current.soy.status === 'scout') alerts.push('Soybean N / nodule signals: scout nodules now (see Nitrogen tab).');
  field.alerts = alerts;
  field.alertsAt = today;
  saveFields();
  renderAlerts(alerts);
}
function renderAlerts(alerts) {
  $('#alerts').innerHTML = alerts.map((t) => `<div class="alert">${esc(t)}</div>`).join('');
}

// ---------- scouting ----------
const noteLayer = L.layerGroup().addTo(map);
let notePos = null, photoBlob = null;
const SEV_COLORS = { 1: '#2f7d4a', 2: '#c98a12', 3: '#c0392b' };
$('#form-note').category.innerHTML = CATEGORIES.map((c) => `<option>${esc(c)}</option>`).join('');

async function renderScout() {
  if (!current) return;
  const { field } = current;
  $('#nodule-box').hidden = field.crop !== 'soybean';
  let notes = [];
  try { notes = await notesFor(field.id); } catch (e) { console.warn('notes', e); }
  if (current?.field.id !== field.id) return;
  current.notes = notes;
  $('#note-empty').hidden = notes.length > 0;
  noteLayer.clearLayers();
  for (const n of notes) {
    if (n.lat == null) continue;
    L.circleMarker([n.lat, n.lon], { radius: 7, color: '#fff', weight: 2, fillColor: SEV_COLORS[n.severity] || '#66736a', fillOpacity: 1 })
      .bindPopup(`<b>${esc(n.category)}</b><br>${esc(n.createdAt.slice(0, 10))}<br>${esc(n.text || '')}`)
      .addTo(noteLayer);
  }
  const urls = [];
  $('#note-list').innerHTML = notes.map((n) => {
    let img = '';
    if (n.photo) { const u = URL.createObjectURL(n.photo); urls.push(u); img = `<img src="${u}" alt="">`; }
    const nod = n.nodules && n.nodules.perPlant != null ? `<div class="meta">Nodules: ${esc(n.nodules.perPlant)}/plant${n.nodules.pinkPct != null ? `, ${esc(n.nodules.pinkPct)}% pink` : ''} — ${esc(noduleReading(n.nodules))}</div>` : '';
    const smp = n.sample?.biomass && n.sample?.nPct ? `<div class="meta">Sample: ${esc(n.sample.biomass)} Mg/ha, ${esc(n.sample.nPct)}% N</div>` : '';
    return `<li data-id="${esc(n.id)}">${img}<div><strong>${esc(n.category)}</strong> <span class="sev${esc(n.severity)}">· sev ${esc(n.severity)}</span>
      <div class="meta">${esc(n.createdAt.slice(0, 16).replace('T', ' '))}${n.lat != null ? ` · ${n.lat.toFixed(5)}, ${n.lon.toFixed(5)}` : ''}</div>
      ${n.text ? `<div>${esc(n.text)}</div>` : ''}${nod}${smp}</div><button class="ghost del" data-del="${esc(n.id)}">Delete</button></li>`;
  }).join('');
  $$('#note-list li').forEach((li) => {
    li.onclick = (e) => {
      if (e.target.dataset.del) return;
      const n = notes.find((x) => x.id === li.dataset.id);
      if (n?.lat != null) map.setView([n.lat, n.lon], Math.max(map.getZoom(), 16));
    };
  });
  $$('#note-list [data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('Delete this note?')) return;
    await deleteNote(b.dataset.del);
    renderScout();
  }));
}

function openNoteForm(pos, how) {
  notePos = pos;
  photoBlob = null;
  const f = $('#form-note');
  f.reset();
  $('#note-preview').hidden = true;
  $('#note-pos').textContent = `${how}: ${pos.lat.toFixed(6)}, ${pos.lon.toFixed(6)}${pos.acc ? ` (±${Math.round(pos.acc)} m)` : ''}`;
  if (current.field.crop === 'soybean') f.category.value = 'Nodules / BNF';
  f.hidden = false;
  $('#note-hint').hidden = true;
  f.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeNoteForm() {
  $('#form-note').hidden = true;
  $('#note-hint').hidden = true;
  pickMode = false;
  map.getContainer().style.cursor = '';
}

$('#btn-note-gps').onclick = async () => {
  $('#btn-note-gps').disabled = true;
  $('#note-hint').hidden = false;
  $('#note-hint').textContent = 'Getting your GPS position…';
  try {
    const p = await currentPosition();
    showMe(p);
    openNoteForm(p, 'GPS position');
  } catch (e) {
    $('#note-hint').textContent = `${e.message}. Use "Note on map" instead.`;
  } finally { $('#btn-note-gps').disabled = false; }
};
$('#btn-note-map').onclick = () => {
  pickMode = true;
  $('#note-hint').hidden = false;
  $('#note-hint').textContent = 'Tap the map where the problem is.';
  map.getContainer().style.cursor = 'crosshair';
};
map.on('click', (e) => {
  if (!pickMode || !current) return;
  pickMode = false;
  map.getContainer().style.cursor = '';
  openNoteForm({ lat: e.latlng.lat, lon: e.latlng.lng }, 'Map point');
});
$('#btn-note-cancel').onclick = closeNoteForm;
$('#form-note').photo.onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    photoBlob = await compressPhoto(file);
    const img = $('#note-preview');
    img.src = URL.createObjectURL(photoBlob);
    img.hidden = false;
  } catch { photoBlob = file; }
};
$('#form-note').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const num = (k) => (fd.get(k) === '' || fd.get(k) == null ? null : +fd.get(k));
  const note = {
    fieldId: current.field.id, createdAt: new Date().toISOString(), lat: notePos.lat, lon: notePos.lon, acc: notePos.acc ?? null,
    category: fd.get('category'), severity: +fd.get('severity'), text: fd.get('text').trim(), photo: photoBlob,
  };
  if (current.field.crop === 'soybean' && num('perPlant') != null) {
    note.nodules = { plants: num('plants'), perPlant: num('perPlant'), pinkPct: num('pinkPct'), waterlogged: fd.get('waterlogged') || null };
  }
  if (num('biomass') && num('nPct')) note.sample = { biomass: num('biomass'), nPct: num('nPct') };
  await saveNote(note);
  closeNoteForm();
  renderScout();
};

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
}
const safeName = (s) => s.replace(/[^\w\- ]+/g, '').trim() || 'field';
$('#btn-notes-geojson').onclick = () => {
  if (!current?.notes?.length) return alert('No notes to export yet.');
  download(`${safeName(current.field.name)} notes.geojson`, JSON.stringify(notesToGeoJSON(current.field, current.notes), null, 1), 'application/geo+json');
};
$('#btn-notes-csv').onclick = () => {
  const csv = notesToTrainingCSV(current.field, current.notes || []);
  if (csv.split('\n').length < 2) return alert('No notes with a plant sample (biomass and %N) yet.');
  download(`${safeName(current.field.name)} samples.csv`, csv, 'text/csv');
};

// ---------- live location ----------
let meMarker = null, watchId = null;
function showMe(p) {
  const ll = [p.lat, p.lon];
  if (!meMarker) meMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [20, 20] }), interactive: false }).addTo(map);
  else meMarker.setLatLng(ll);
}
const Locate = L.Control.extend({
  options: { position: 'topleft' },
  onAdd() {
    const b = L.DomUtil.create('div', 'leaflet-bar locate-btn');
    b.title = 'Show my location';
    b.innerHTML = '&#9678;';
    L.DomEvent.on(b, 'click', (e) => {
      L.DomEvent.stop(e);
      if (!navigator.geolocation) return alert('GPS not available in this browser.');
      if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; meMarker?.remove(); meMarker = null; return; }
      let first = true;
      watchId = navigator.geolocation.watchPosition((pos) => {
        const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        showMe(p);
        if (first) { map.setView([p.lat, p.lon], Math.max(map.getZoom(), 16)); first = false; }
      }, (err) => { alert('Location: ' + err.message); watchId = null; }, { enableHighAccuracy: true });
    });
    return b;
  },
});
new Locate().addTo(map);

// ---------- installable app / offline ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#btn-install').hidden = false; });
$('#btn-install').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#btn-install').hidden = true; };
const updateOnline = () => { $('#offline-banner').hidden = navigator.onLine; };
window.addEventListener('online', updateOnline);
window.addEventListener('offline', updateOnline);
updateOnline();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
}

renderList();
