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
| **Field app (installable, offline)** | Install on a phone from the browser; scouting notes with photo, GPS pin, severity, soybean nodule check and plant sample; live location; alerts for vigor drops, high stress and nodule problems; exports notes (GeoJSON) and samples for model training (CSV) | Browser storage (IndexedDB), service worker |
| **Nitrogen — soybean** | N / nodule (BNF) status: in‑field chlorophyll sufficiency zones, chlorophyll trend, BNF weather risk, NNI from a plant sample, scouting actions | Literature‑calibrated (see below); optional fine‑tuned model |
| **Nitrogen — corn** | Probability the crop is N‑deficient at V6–V10, satellite‑only or satellite + soil tests | [N Scout models — Ciampitti Lab, HackIL 2026](https://github.com/Ciampitti-Lab/HackIL) |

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

## Using it in the field

1. Open the site on your phone (Chrome on Android: menu → **Install app**; iPhone Safari: Share → **Add to Home Screen**). The app opens like a native app and works without signal.
2. Open a field once while online so its images and weather are saved on the phone.
3. In the field: **Scout → + Note at my location** (GPS) or **+ Note on map**. Add a photo, severity, and for soybean the nodule check (plants dug, nodules per plant, % pink inside, waterlogging). Add shoot biomass and %N if you sampled plants.
4. Notes stay on that phone. **Export samples for model training (CSV)** writes them in the format `tools/finetune_soybean.py` reads, closing the loop from scouting to a fine‑tuned soybean model.

Notes and fields live only on the device that made them; syncing across a team needs the backend on the roadmap.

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
| `js/soybean.js` | Soybean N/BNF assessment (rules + NNI) |
| `js/soymodel.js` | Loads `models/n_soybean.json` if a fine‑tuned model exists |
| `tools/finetune_soybean.py` | Fine‑tunes the soybean model from field plots and exports it |
| `js/nitrogen.js` | V6–V10 stage matching, HackIL spectral indices, weather features, model scoring |
| `js/app.js` | UI: map, drawing, fields, tabs, charts, alerts, live location |
| `js/scout.js` | Offline scouting notes (IndexedDB), photo compression, exports |
| `sw.js`, `manifest.webmanifest` | Installable app and offline cache |
| `tools/export_hackil_models.py` | Converts HackIL `.pkl` models → `models/*.json` (verified identical to scikit‑learn to 1e‑16) |

### Turgor stress score (MVP heuristic)

Weighted 0–100 score over the last 30 days: water deficit (rain − ET₀, 30 %), heat days ≥ 35 °C (25 %), longest dry spell (15 %) and low canopy water NDMI (30 %, only when NDVI > 0.4). Weights are renormalised when there is no canopy yet. **It is a transparent placeholder**: the plan is to swap `js/stress.js` for the calibrated soybean drought/heat index from `soy-stress-index`.

### Nitrogen module

Re‑uses the N Scout pipeline: V‑stages = planting + 30/34/38/42/46 days; for each stage the nearest cloud‑free scene within ± 6 days; 16 features per stage (5 bands + NDVI, GNDVI, NDRE, EVI2, CIrededge, NIRv, SAVI, OSAVI, TGI, MCARI, OCARI); missing stages imputed with training means (the models were trained with stage dropout for exactly this). The fusion model is used when ≥ 3 soil inputs are entered.

**Caveats (shown in the app):** trained on 7 US Midwest corn trials (2016) with Sentinel‑2 *L1C* top‑of‑atmosphere reflectance, while this app feeds *L2A* surface reflectance; satellite‑only held‑out AUC was 0.63, fusion ≈ 0.90. Treat outputs as scouting prompts, not recommendations, until validated on local trials.

### Soybean nitrogen module

Soybean gets most of its N from biological N₂ fixation (on average 50–60% of uptake; Salvagiotti et al. 2008), so a low‑N signal usually means nodules are not working (poor inoculation or nodulation, drought, waterlogging, heat, acidity) or another nutrient (S, K) is short. Fertilizer N rarely pays: 93% of site‑specific N‑rate responses across 207 US environments were not significant (Mourtzinis et al. 2018), and N fertilizer cut BNF by ~44% in field experiments (Santachiara et al. 2019). The module therefore says **where and why to scout**, not how much N to apply.

| Signal | How | Flag |
|---|---|---|
| In‑field chlorophyll | Red‑edge chlorophyll index CIre = NIR/RE − 1 (Clevers & Gitelson 2013) on canopy pixels (NDVI > 0.6); reference = field 95th percentile (virtual reference, Holland & Schepers 2013); sufficiency index on the NDRE‑equivalent scale NDRE = CI/(CI+2) | ≥ 10% of canopy with SI < 0.90 = watch, ≥ 25% = scout zones |
| Chlorophyll trend | Change in mean CIre between the last two canopy images (≤ 25 days apart) while NDVI holds | drop ≥ 15% before maturity |
| BNF weather risk (21 d) | Drought (rain − ET₀ < −60 mm or dry spell ≥ 10 d), waterlogging (≥ 100 mm in 3 d), heat (≥ 4 days ≥ 35 °C) | each adds risk |
| Plant sample | NNI = %N ÷ %Nc, critical curve %Nc = 5.0·W^−0.38 from non‑nodulating genotypes (nodulating crops ≈ 4.9·W^−0.26); W floored at 1 Mg/ha | NNI < 0.9 strong, < 1 mild |

Status: **OK** / **Watch** / **Scout nodules now**, with scouting steps (nodule count and colour, inoculation/pH/waterlogging history, rule out S/K deficiency with a tissue test). The thresholds are literature‑based starting values, to be replaced by the fine‑tuned model below.

### Fine‑tuning the soybean model on your own field data

No open dataset pairs soybean tissue N/biomass with Sentinel‑2, so the shipped module is rule‑based. With your own plots:

```bash
pip install numpy pandas scipy scikit-learn requests
python tools/finetune_soybean.py my_plots.csv --dry-run   # report cross-validated skill only
python tools/finetune_soybean.py my_plots.csv             # writes models/n_soybean.json
```

`my_plots.csv` follows `tools/plots_template.csv` (plot, site, lon/lat or a GeoJSON `geometry`, planting date, sample date, shoot biomass Mg/ha, shoot %N). The script labels each plot with the soybean NNI, extracts the nearest cloud‑free Sentinel‑2 image (± 6 days), and **fine‑tunes from the N Scout corn model**: logistic regression with an L2 penalty pulling coefficients toward the corn model's (stage‑averaged) coefficients, λ chosen by leave‑one‑site‑out cross‑validation (λ → ∞ keeps the corn model, λ → 0 learns soybean from scratch). Once `models/n_soybean.json` is committed, the app shows its probability next to the rule‑based result. Aim for 100+ samples across several sites, years and contrasting BNF situations (inoculated vs. not, waterlogged spots). `--selftest` checks the pipeline on real imagery with synthetic labels and never exports to `models/`.

## References

- Ciampitti, I.A. & Salvagiotti, F. (2018). New insights into soybean biological nitrogen fixation. *Agronomy Journal* 110:1185–1196.
- Clevers, J.G.P.W. & Gitelson, A.A. (2013). Remote estimation of crop and grass chlorophyll and nitrogen content using red‑edge bands on Sentinel‑2 and ‑3. *Int. J. Applied Earth Observation and Geoinformation* 23:344–351.
- Divito, G.A., Echeverría, H.E., Andrade, F.H. & Sadras, V.O. (2016). Soybean shows an attenuated nitrogen dilution curve irrespective of maturity group and sowing date. *Field Crops Research* 186:1–9.
- Holland, K.H. & Schepers, J.S. (2013). Use of a virtual‑reference concept to interpret active crop canopy sensor data. *Precision Agriculture* 14:71–85.
- Mourtzinis, S. et al. (2018). Soybean response to nitrogen application across the United States: a synthesis‑analysis. *Field Crops Research* 215:74–82.
- Salvagiotti, F. et al. (2008). Nitrogen uptake, fixation and response to fertilizer N in soybeans: a review. *Field Crops Research* 108:1–13.
- Santachiara, G., Salvagiotti, F. & Rotundo, J.L. (2019). Nutritional and environmental effects on biological nitrogen fixation in soybean: a meta‑analysis. *Field Crops Research* 240:106–115.
- Santachiara, G., Salvagiotti, F., Gerde, J.A. & Rotundo, J.L. (2018). Does biological nitrogen fixation modify soybean nitrogen dilution curves? *Field Crops Research* 223:171–178.
- Soybean critical N dilution curve using non‑nodulating genotypes (2025) — source of %Nc = 5.0·W^−0.38. *Verify the full citation before publishing.*
- Ciampitti, I.A. et al. (2021). Does the critical N dilution curve for maize crop vary across genotype × environment × management scenarios? *European Journal of Agronomy* 123:126215 (corn NNI used by N Scout).

## Roadmap

- [ ] Backend (FastAPI + PostGIS) for accounts, team sync of fields and scouting notes, caching; auto‑detect field boundaries
- [ ] Push notifications for alerts
- [ ] Replace heuristic with the calibrated **soy‑stress‑index** model; R$/ha risk for co‑ops, banks and insurers
- [ ] Fine‑tune the soybean N model with field plots (USP / Embrapa trials) and re‑train corn on L2A and safrinha data
- [ ] Field anomaly alerts (email/WhatsApp) when NDVI/NDMI drops vs. the field's own history
- [ ] Zone maps export (shapefile / ISOXML) for variable‑rate application
- [ ] Planet / Sentinel‑1 radar fusion for cloudy seasons

## Credits

Imagery: Copernicus Sentinel‑2 (ESA) via Microsoft Planetary Computer · Weather: Open‑Meteo · Nitrogen models: Ciampitti Lab N Scout (MIT) — see [NOTICE.md](NOTICE.md).
