// Daily weather from Open-Meteo (free, no key): ERA5 archive for the past,
// forecast API for the last days and the coming week.

const DAILY = 'temperature_2m_max,temperature_2m_min,precipitation_sum,et0_fao_evapotranspiration,shortwave_radiation_sum';

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

function toRows(d) {
  const t = d.daily;
  return t.time.map((date, i) => ({
    date,
    tmax: t.temperature_2m_max[i],
    tmin: t.temperature_2m_min[i],
    rain: t.precipitation_sum[i],
    et0: t.et0_fao_evapotranspiration[i],
    solar: t.shortwave_radiation_sum[i], // MJ m-2 day-1
  }));
}

export async function getWeather(lat, lon, start) {
  const today = iso(new Date());
  const archiveEnd = addDays(today, -6);
  const base = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&daily=${DAILY}&timezone=auto`;
  const jobs = [];
  if (start <= archiveEnd) {
    jobs.push(fetch(`https://archive-api.open-meteo.com/v1/archive?${base}&start_date=${start}&end_date=${archiveEnd}`).then((r) => r.json()));
  } else jobs.push(Promise.resolve(null));
  jobs.push(fetch(`https://api.open-meteo.com/v1/forecast?${base}&past_days=10&forecast_days=7`).then((r) => r.json()));
  const [arch, fc] = await Promise.all(jobs);
  const byDate = new Map();
  if (fc && fc.daily) for (const r of toRows(fc)) byDate.set(r.date, { ...r, forecast: r.date > today });
  if (arch && arch.daily) for (const r of toRows(arch)) if (r.tmax != null) byDate.set(r.date, r); // archive wins
  return [...byDate.values()].filter((r) => r.date >= start).sort((a, b) => a.date.localeCompare(b.date));
}

/** Summaries used by the stress score (observed days only). */
export function summarize(rows, from, to) {
  const w = rows.filter((r) => r.date >= from && r.date <= to && !r.forecast && r.tmax != null);
  let rain = 0, et0 = 0, heat = 0, spell = 0, maxSpell = 0;
  for (const r of w) {
    rain += r.rain || 0;
    et0 += r.et0 || 0;
    if (r.tmax >= 35) heat++;
    if ((r.rain || 0) < 1) { spell++; maxSpell = Math.max(maxSpell, spell); } else spell = 0;
  }
  return { days: w.length, rain, et0, balance: rain - et0, heatDays: heat, maxDrySpell: maxSpell, tmaxMean: w.length ? w.reduce((a, r) => a + r.tmax, 0) / w.length : null };
}

export { addDays, iso };
