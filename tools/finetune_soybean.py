"""Fine-tune a soybean N-status model from field plots and export it for the app.

Input CSV (one row per plant sample):
    plot_id, site, lon, lat, planting_date, sample_date, biomass_mg_ha, n_pct
  - site: experiment/farm id, used for leave-one-site-out cross-validation
  - biomass_mg_ha: shoot dry biomass (Mg/ha); n_pct: shoot N concentration (%)
  - optional: nni (if you already computed it), geometry (GeoJSON polygon of the plot)

What it does
  1. Label: NNI = n_pct / (5.0 * W^-0.38) (soybean critical N dilution curve from
     non-nodulating genotypes; W floored at 1 Mg/ha). Deficient = NNI < 1.
  2. Features: for each plot, the nearest cloud-free Sentinel-2 L2A scene within
     +/- MAX_GAP days of sampling (Microsoft Planetary Computer, no key) ->
     5 bands + the 11 N Scout indices + days after planting (17 features).
  3. Fine-tune: L2-regularised logistic regression whose coefficients are pulled
     toward a prior taken from the Ciampitti Lab N Scout corn model (stage-averaged,
     standardised units) instead of toward zero:
         loss = weighted log-loss + lam * ||w - w_corn||^2
     lam is picked by cross-validation (leave-one-site-out when >= 3 sites).
     lam -> infinity keeps the corn model; lam -> 0 learns soybean from scratch.
  4. Export models/n_soybean.json (same layout the app reads) with CV metrics.

Usage
    python tools/finetune_soybean.py plots.csv            # train + export
    python tools/finetune_soybean.py plots.csv --dry-run  # train, report, no export
    python tools/finetune_soybean.py --selftest           # pipeline check on real imagery
                                                          # with SYNTHETIC labels (never exported)
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import requests
from scipy.optimize import minimize
from sklearn.metrics import roc_auc_score, fbeta_score

ROOT = Path(__file__).resolve().parents[1]
STAC = "https://planetarycomputer.microsoft.com/api/stac/v1/search"
DATA = "https://planetarycomputer.microsoft.com/api/data/v1"
MAX_GAP = 6
CRIT_A, CRIT_B, MIN_W = 5.0, 0.38, 1.0
BANDS = {"blue_B02": "B02", "green_B03": "B03", "red_B04": "B04", "rededge_B05": "B05", "nir_B08": "B08"}
INDICES = ["NDVI", "GNDVI", "NDRE", "EVI2", "CIrededge", "NIRv", "SAVI", "OSAVI", "TGI", "MCARI", "OCARI"]
FEATURES = list(BANDS) + INDICES + ["dap"]
LAMBDAS = [0.0, 0.01, 0.03, 0.1, 0.3, 1, 3, 10, 100]
session = requests.Session()


# ---------------------------------------------------------------- labels
def soybean_nni(biomass, n_pct):
    w = np.maximum(np.asarray(biomass, float), MIN_W)
    return np.asarray(n_pct, float) / (CRIT_A * w ** -CRIT_B)


# ---------------------------------------------------------------- features
def indices(b):
    blue, green, red, re, nir = (b[k] for k in BANDS)
    ndvi = (nir - red) / (nir + red)
    return {
        "NDVI": ndvi, "GNDVI": (nir - green) / (nir + green), "NDRE": (nir - re) / (nir + re),
        "EVI2": 2.5 * (nir - red) / (nir + 2.4 * red + 1), "CIrededge": nir / re - 1, "NIRv": nir * ndvi,
        "SAVI": 1.5 * (nir - red) / (nir + red + 0.5), "OSAVI": (nir - red) / (nir + red + 0.16),
        "TGI": green - 0.39 * red - 0.61 * blue,
        "MCARI": (re - red - 0.2 * (re - green)) * (re / red),
        "OCARI": (re - red - 0.2 * (re - green)) / (re / red),
    }


def plot_geometry(row, size_m=20.0):
    if isinstance(row.get("geometry"), str) and row["geometry"].strip():
        return json.loads(row["geometry"])
    lat, lon = float(row["lat"]), float(row["lon"])
    dlat = size_m / 2 / 111_320
    dlon = dlat / math.cos(math.radians(lat))
    ring = [[lon - dlon, lat - dlat], [lon + dlon, lat - dlat], [lon + dlon, lat + dlat], [lon - dlon, lat + dlat], [lon - dlon, lat - dlat]]
    return {"type": "Polygon", "coordinates": [ring]}


def scene_features(item, geom):
    o = 1000 if float(item["properties"].get("s2:processing_baseline", "0")) >= 4 else 0
    exprs = [f"({b}-{o})/10000" for b in BANDS.values()] + ["where((SCL==3)|(SCL==8)|(SCL==9)|(SCL==10)|(SCL==0),1,0)"]
    r = session.post(f"{DATA}/item/statistics", params={
        "collection": "sentinel-2-l2a", "item": item["id"], "expression": ";".join(exprs),
        "asset_as_band": "true", "max_size": 256}, json={"type": "Feature", "properties": {}, "geometry": geom}, timeout=90)
    r.raise_for_status()
    st = list(r.json()["properties"]["statistics"].values())
    bands = {k: st[i]["mean"] for i, k in enumerate(BANDS)}
    return bands, st[-1]["mean"]


def extract(row):
    geom = plot_geometry(row)
    d = date.fromisoformat(str(row["sample_date"])[:10])
    body = {"collections": ["sentinel-2-l2a"], "intersects": geom,
            "datetime": f"{d - timedelta(days=MAX_GAP)}T00:00:00Z/{d + timedelta(days=MAX_GAP)}T23:59:59Z",
            "query": {"eo:cloud_cover": {"lt": 80}}, "limit": 50,
            "fields": {"include": ["id", "properties.datetime", "properties.s2:processing_baseline"], "exclude": ["assets"]}}
    items = session.post(STAC, json=body, timeout=60).json().get("features", [])
    items.sort(key=lambda it: abs((date.fromisoformat(it["properties"]["datetime"][:10]) - d).days))
    for it in items:
        bands, cloud = scene_features(it, geom)
        if cloud < 0.1 and all(v and v > 0 for v in bands.values()):
            f = {**bands, **indices(bands)}
            f["dap"] = (d - date.fromisoformat(str(row["planting_date"])[:10])).days
            f["image_date"] = it["properties"]["datetime"][:10]
            return f
    return None


# ---------------------------------------------------------------- prior from corn
def corn_prior():
    m = json.loads((ROOT / "models" / "n_remote_sensing.json").read_text())
    w = []
    for f in FEATURES:
        cs = [c for name, c in zip(m["features"], m["coef"]) if name.rsplit("_V", 1)[0] == f]
        w.append(float(np.mean(cs)) if cs else 0.0)
    return np.array(w), float(m["intercept"])


# ---------------------------------------------------------------- model
def fit(X, y, w_prior, b_prior, lam):
    pos = y.mean()
    sw = np.where(y == 1, 0.5 / max(pos, 1e-6), 0.5 / max(1 - pos, 1e-6))  # balanced weights

    def obj(theta):
        w, b = theta[:-1], theta[-1]
        z = X @ w + b
        ll = np.sum(sw * (np.logaddexp(0, z) - y * z)) / len(y)
        g = sw * (1 / (1 + np.exp(-z)) - y) / len(y)
        dw = X.T @ g + 2 * lam * (w - w_prior)
        return ll + lam * np.sum((w - w_prior) ** 2), np.append(dw, g.sum())

    theta0 = np.append(w_prior, b_prior)
    res = minimize(obj, theta0, jac=True, method="L-BFGS-B")
    return res.x[:-1], res.x[-1]


def predict(X, w, b):
    return 1 / (1 + np.exp(-(X @ w + b)))


def cv_auc(df, X, y, w_prior, b_prior, lam):
    groups = df["site"].astype(str).values if "site" in df and df["site"].nunique() >= 3 else np.arange(len(y)) % 5
    p = np.zeros(len(y))
    for g in np.unique(groups):
        te = groups == g
        tr = ~te
        if len(np.unique(y[tr])) < 2:
            p[te] = y[tr].mean()
            continue
        mu, sd = X[tr].mean(0), X[tr].std(0) + 1e-9
        w, b = fit((X[tr] - mu) / sd, y[tr], w_prior, b_prior, lam)
        p[te] = predict((X[te] - mu) / sd, w, b)
    return roc_auc_score(y, p) if len(np.unique(y)) == 2 else float("nan"), p


def train(df, export=True, out=ROOT / "models" / "n_soybean.json", tag="trained"):
    if "nni" not in df or df["nni"].isna().all():
        df["nni"] = soybean_nni(df["biomass_mg_ha"], df["n_pct"])
    rows = []
    for i, r in df.iterrows():
        f = extract(r)
        print(f"  plot {r.get('plot_id', i)}: {'image ' + f['image_date'] if f else 'no clear image within ±%dd' % MAX_GAP}")
        if f:
            rows.append({**r.to_dict(), **f})
    d = pd.DataFrame(rows)
    if len(d) < 12:
        sys.exit(f"Only {len(d)} plots have a clear image — need at least 12 (ideally 100+ across sites/years).")
    y = (d["nni"] < 1).astype(int).values
    if y.min() == y.max():
        sys.exit("All plots have the same label (NNI all < 1 or all >= 1) — include contrasting N/BNF situations.")
    X = d[FEATURES].values.astype(float)
    w_prior, b_prior = corn_prior()
    scores = {lam: cv_auc(d, X, y, w_prior, b_prior, lam)[0] for lam in LAMBDAS}
    for lam, a in scores.items():
        print(f"  lambda={lam:<6} CV AUC={a:.3f}")
    lam = max(scores, key=lambda k: (np.nan_to_num(scores[k], nan=-1), k))
    auc_prior_only = scores[100]
    mu, sd = X.mean(0), X.std(0) + 1e-9
    w, b = fit((X - mu) / sd, y, w_prior, b_prior, lam)
    p = predict((X - mu) / sd, w, b)
    thr = max(np.linspace(0.05, 0.95, 91), key=lambda t: fbeta_score(y, (p >= t).astype(int), beta=2, zero_division=0))
    model = {
        "name": "soybean_nni_logreg_finetuned_from_hackil", "status": tag,
        "positive_class": "soybean N-limited (NNI < 1, critical curve 5.0*W^-0.38)",
        "features": FEATURES, "scaler_mean": mu.tolist(), "scaler_scale": sd.tolist(),
        "coef": w.tolist(), "intercept": float(b), "threshold": float(thr),
        "lambda": lam, "cv_auc": float(scores[lam]), "cv_auc_corn_prior": float(auc_prior_only),
        "n_train": int(len(y)), "n_deficient": int(y.sum()),
        "sites": int(d["site"].nunique()) if "site" in d else None,
        "prior": "Ciampitti Lab N Scout corn RS model (MIT), stage-averaged coefficients",
    }
    print(f"\nChosen lambda={lam}  CV AUC={scores[lam]:.3f}  (corn prior only: {auc_prior_only:.3f})  n={len(y)}  deficient={y.sum()}")
    if export:
        out.write_text(json.dumps(model, indent=1))
        print(f"Exported {out}")
    return model


def selftest():
    """Real Sentinel-2 extraction on 24 small plots in a Mato Grosso pivot, SYNTHETIC labels.
    Checks the pipeline end to end; the model is written to /tmp and must not be used."""
    rng = np.random.default_rng(1)
    lat0, lon0 = -12.6362, -55.7424
    rows = []
    for i in range(24):
        a, r = rng.uniform(0, 2 * np.pi), rng.uniform(0, 0.007)
        rows.append({"plot_id": f"T{i}", "site": f"S{i % 4}", "lat": lat0 + r * np.sin(a), "lon": lon0 + r * np.cos(a),
                     "planting_date": "2026-10-15", "sample_date": "2026-12-01", "biomass_mg_ha": 3.0, "n_pct": np.nan})
    df = pd.DataFrame(rows)
    feats = [extract(r) for _, r in df.iterrows()]
    ci = np.array([f["CIrededge"] if f else np.nan for f in feats])
    # synthetic truth: lower red-edge chlorophyll -> lower tissue N (+ noise)
    df["n_pct"] = 3.0 + 0.9 * (ci - np.nanmedian(ci)) / (np.nanstd(ci) + 1e-9) + rng.normal(0, 0.3, len(df))
    print("SELF-TEST with SYNTHETIC labels (pipeline check only)")
    return train(df, export=True, out=Path("/tmp/n_soybean_SELFTEST.json"), tag="SELFTEST-synthetic-do-not-use")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("csv", nargs="?")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    if a.selftest:
        selftest()
    elif a.csv:
        train(pd.read_csv(a.csv), export=not a.dry_run)
    else:
        ap.print_help()
