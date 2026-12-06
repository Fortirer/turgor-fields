// Offline scouting notes stored in the browser (IndexedDB): text, category,
// severity, GPS point, a compressed photo and an optional soybean nodule check
// and plant sample. Notes export as GeoJSON or as a CSV in the format of
// tools/plots_template.csv, so field samples feed the fine-tuning pipeline.

const DB = 'turgor-scout';
const STORE = 'notes';
let dbp;

function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('field', 'fieldId');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
  });
}

export const CATEGORIES = ['Nodules / BNF', 'Water stress', 'Waterlogging', 'Nutrient', 'Pest', 'Disease', 'Weeds', 'Other'];

export async function saveNote(note) {
  note.id = note.id || crypto.randomUUID();
  note.updatedAt = new Date().toISOString();
  await tx('readwrite', (s) => s.put(note));
  return note;
}
export async function deleteNote(id) { await tx('readwrite', (s) => s.delete(id)); }
export async function notesFor(fieldId) {
  const d = await db();
  return new Promise((res, rej) => {
    const r = d.transaction(STORE).objectStore(STORE).index('field').getAll(fieldId);
    r.onsuccess = () => res(r.result.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    r.onerror = () => rej(r.error);
  });
}
export async function deleteNotesFor(fieldId) {
  for (const n of await notesFor(fieldId)) await deleteNote(n.id);
}

/** Resize a photo to max 1280 px JPEG so hundreds of notes fit offline. */
export async function compressPhoto(file, max = 1280) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
}

export function currentPosition(timeout = 15000) {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('GPS not available in this browser'));
    navigator.geolocation.getCurrentPosition(
      (p) => res({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
      (e) => rej(new Error(e.message || 'Location permission denied')),
      { enableHighAccuracy: true, timeout, maximumAge: 30000 },
    );
  });
}

/** Share of nodules fixing (pink/red inside) → plain-language reading. */
export function noduleReading(n) {
  if (!n || n.plants == null || n.perPlant == null) return '';
  const pink = n.pinkPct ?? null;
  // Rough field guide: active nodulation at R1+ usually shows well over 10 nodules per plant, mostly pink/red inside.
  if (n.perPlant < 5 || (pink != null && pink < 50)) return 'Poor nodulation / low fixation';
  if (n.perPlant < 10 || (pink != null && pink < 75)) return 'Moderate nodulation';
  return 'Good nodulation';
}

const csvCell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

export function notesToGeoJSON(field, notes) {
  return {
    type: 'FeatureCollection',
    features: notes.filter((n) => n.lat != null).map((n) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [n.lon, n.lat] },
      properties: {
        field: field.name, crop: field.crop, date: n.createdAt.slice(0, 10), category: n.category, severity: n.severity,
        text: n.text, nodules_plants: n.nodules?.plants ?? null, nodules_per_plant: n.nodules?.perPlant ?? null,
        nodules_pink_pct: n.nodules?.pinkPct ?? null, waterlogged: n.nodules?.waterlogged ?? null,
        biomass_mg_ha: n.sample?.biomass ?? null, n_pct: n.sample?.nPct ?? null, has_photo: !!n.photo,
      },
    })),
  };
}

/** CSV in the fine-tuning template format (only notes with a plant sample). */
export function notesToTrainingCSV(field, notes) {
  const head = 'plot_id,site,lon,lat,planting_date,sample_date,biomass_mg_ha,n_pct,nodules_per_plant,nodules_pink_pct,note';
  const rows = notes.filter((n) => n.lat != null && n.sample?.biomass && n.sample?.nPct).map((n) => [
    n.id.slice(0, 8), field.name, n.lon.toFixed(6), n.lat.toFixed(6), field.planting, n.createdAt.slice(0, 10),
    n.sample.biomass, n.sample.nPct, n.nodules?.perPlant ?? '', n.nodules?.pinkPct ?? '', n.text || '',
  ].map(csvCell).join(','));
  return [head, ...rows].join('\n');
}
