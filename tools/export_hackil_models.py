"""Export the Ciampitti Lab HackIL (N Scout) logistic-regression models to JSON
so the browser can score nitrogen-deficiency risk without a Python backend.

Usage:
    git clone --depth 1 https://github.com/Ciampitti-Lab/HackIL.git /tmp/HackIL
    python tools/export_hackil_models.py /tmp/HackIL

Source models: MIT License, Copyright (c) 2026 Ciampitti Lab.
"""
import json
import sys
from pathlib import Path

import joblib

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/HackIL")
OUT = Path(__file__).resolve().parents[1] / "models"

for name in ["remote_sensing", "fusion"]:
    b = joblib.load(SRC / "models" / name / "LogisticRegression_clf.pkl")
    cols = list(b["feat_cols"])
    sc, m = b["scaler"], b["model"]
    assert list(sc.feature_names_in_) == cols if hasattr(sc, "feature_names_in_") else True
    out = {
        "name": f"hackil_{name}_logreg",
        "source": "https://github.com/Ciampitti-Lab/HackIL (MIT)",
        "positive_class": "N deficient (NNI < 1)",
        "stages": list(b["stages"]),
        "threshold": float(b["threshold"]),
        "features": cols,
        "col_means": [float(b["col_means"][c]) for c in cols],
        "scaler_mean": [float(v) for v in sc.mean_],
        "scaler_scale": [float(v) for v in sc.scale_],
        "coef": [float(v) for v in m.coef_[0]],
        "intercept": float(m.intercept_[0]),
        "classes": [int(c) for c in m.classes_],
    }
    (OUT / f"n_{name}.json").write_text(json.dumps(out, indent=1))
    print(name, len(cols), "features, threshold", round(out["threshold"], 3), "classes", out["classes"])
