# Turgor Fields 🌱🛰️

**Satellite crop monitoring MVP for farms — a OneSoil-style web app built for [Turgor](https://github.com/Fortirer/soy-stress-index).**

Draw (or upload) a field boundary and get, with no login and no API keys:

| Module | What the farmer sees | Data |
|---|---|---|
| **Field maps** | NDVI (vigor), NDRE (chlorophyll / N), NDMI (canopy water) and true‑color images clipped to the field, for every Sentinel‑2 pass | Sentinel‑2 L2A, 10–20 m, every ~5 days |
| **Season curves** | Field‑mean NDVI / NDRE / NDMI from every cloud‑free scene since planting | Cloud mask from the Sentinel‑2 scene classification (SCL) |
| **In‑field variability** | Histogram + % of the field clearly below/above the mean → scouting and variable‑rate zones | Pixel statistics |
| **Weather** | Rain, rain − ET₀ water balance, heat days ≥ 35 °C, dry spells, 7‑day forecast | Open‑Meteo (ERA5 + forecast) |
| **Turgor stress score** | 0–100 drought + heat stress for the last 30 days | Weather + NDMI (heuristic MVP, see below) |
| **Nitrogen (corn)** | Probability the crop is N‑deficient at V6–V10, satellite‑only or satellite + soil tests | [N Scout models — Ciampitti Lab, HackIL 2026](https://github.com/Ciampitti-Lab/HackIL) |

![Satellite tab](docs/screenshot-satellite.png)

## Run it

It is a static site (HTML + vanilla JS modules), so any static server works:

```bash
git clone https://github.com/Fortirer/turgor-fields.git
cd turgor-fields
python3 -m http.server 8000
# open http://localhost:8000  →  "Load demo field"
```

**Publish:** the included workflow (`.github/workflows/pages.yml`) deploys to GitHub Pages on every push to `main`.
Enable it in *Settings → Pages → Source: GitHub Actions*. (Pages on a private repo needs a paid GitHub plan; otherwise use Netlify, Vercel or Cloudflare Pages — just point them at the repo root, no build step.)

Fields are stored in the browser (`localStorage`) — fine for demos and pilots; a backend comes next (see roadmap).

## How it works

```
browser ──STAC search──▶ Planetary Computer (Sentinel‑2 L2A scenes over the field)
        ──/item/statistics (1 call per scene)──▶ field means: NDVI, NDRE, NDMI, bands, cloud %
        ──/item/feature.png──▶ field‑clipped colour images
        ──────────────────▶ Open‑Meteo archive + forecast (daily Tmax/Tmin, rain, ET₀, radiation)
        ──models/*.json──▶ N Scout logistic regressions evaluated in JS
```

| File | Role |
|---|---|
| `js/satellite.js` | Scene search, per‑scene field statistics (L2A +1000 DN offset handled for processing baseline ≥ 04.00), clipped images |
| `js/weather.js` | Open‑Meteo merge (archive wins over forecast), 30‑day summaries |
| `js/stress.js` | Turgor stress score |
| `js/nitrogen.js` | V6–V10 stage matching, HackIL spectral indices, weather features, model scoring |
| `js/app.js` | UI: map, drawing, fields, tabs, charts |
| `tools/export_hackil_models.py` | Converts HackIL `.pkl` models → `models/*.json` (verified identical to scikit‑learn to 1e‑16) |

### Turgor stress score (MVP heuristic)

Weighted 0–100 score over the last 30 days: water deficit (rain − ET₀, 30 %), heat days ≥ 35 °C (25 %), longest dry spell (15 %) and low canopy water NDMI (30 %, only when NDVI > 0.4). Weights are renormalised when there is no canopy yet. **It is a transparent placeholder**: the plan is to swap `js/stress.js` for the calibrated soybean drought/heat index from `soy-stress-index`.

### Nitrogen module

Re‑uses the N Scout pipeline: V‑stages = planting + 30/34/38/42/46 days; for each stage the nearest cloud‑free scene within ± 6 days; 16 features per stage (5 bands + NDVI, GNDVI, NDRE, EVI2, CIrededge, NIRv, SAVI, OSAVI, TGI, MCARI, OCARI); missing stages imputed with training means (the models were trained with stage dropout for exactly this). The fusion model is used when ≥ 3 soil inputs are entered.

**Caveats (shown in the app):** trained on 7 US Midwest corn trials (2016) with Sentinel‑2 *L1C* top‑of‑atmosphere reflectance, while this app feeds *L2A* surface reflectance; satellite‑only held‑out AUC was 0.63, fusion ≈ 0.90. Treat outputs as scouting prompts, not recommendations, until validated on local trials.

## Roadmap

- [ ] Backend (FastAPI + PostGIS) for accounts, shared farms and caching; auto‑detect field boundaries
- [ ] Replace heuristic with the calibrated **soy‑stress‑index** model; R$/ha risk for co‑ops, banks and insurers
- [ ] Re‑train the N model on L2A reflectance and Brazilian corn (safrinha) trials
- [ ] Field anomaly alerts (email/WhatsApp) when NDVI/NDMI drops vs. the field's own history
- [ ] Zone maps export (shapefile / ISOXML) for variable‑rate application
- [ ] Planet / Sentinel‑1 radar fusion for cloudy seasons

## Credits

Imagery: Copernicus Sentinel‑2 (ESA) via Microsoft Planetary Computer · Weather: Open‑Meteo · Nitrogen models: Ciampitti Lab N Scout (MIT) — see [NOTICE.md](NOTICE.md).
