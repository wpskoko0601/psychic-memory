"""训练三年技术面 + 排名标签模型的挑战者版本（不写 manifest、不切换线上）。

输入：data/processed_data/training_tech_2024_2026.parquet
输出：src/models/lgb_tech_rank_<时间戳>.pkl / _meta.json / _importance.csv
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path

import joblib
import lightgbm as lgb
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
PATH = DATA / "training_tech_2024_2026.parquet"
TARGET = "excess_ret_10d"

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=63, max_depth=5,
    min_child_samples=20, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def main() -> None:
    df = pd.read_parquet(PATH)
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    df["rank_label"] = df.groupby("trade_date")[TARGET].rank(pct=True, method="average") - 0.5

    m = lgb.LGBMRegressor(**PARAMS)
    m.fit(df[feats].astype("float32"), df["rank_label"].astype("float32"))

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    name = f"lgb_tech_rank_{ts}"
    joblib.dump(m, MODEL_DIR / f"{name}.pkl")
    imp = pd.Series(m.feature_importances_, index=feats).sort_values(ascending=False)
    imp.to_csv(MODEL_DIR / f"{name}_importance.csv", header=["importance"])

    cv = json.loads((DATA / "rank_model_cv.json").read_text(encoding="utf-8"))
    holdout = json.loads((DATA / "tech_holdout_2026.json").read_text(encoding="utf-8"))
    meta = {
        "model_file": f"{name}.pkl",
        "created_at": ts,
        "status": "challenger",
        "status_note": "未写入 models_manifest.json，未切换线上；仅研究/待评审",
        "task": "cross_sectional_rank_excess_10d",
        "target": "excess_ret_10d 的当日截面百分位（-0.5~0.5）",
        "features": feats,
        "params": PARAMS,
        "data_file": str(PATH.relative_to(ROOT)),
        "data_sha1": hashlib.sha1(PATH.read_bytes()).hexdigest(),
        "rows": int(len(df)),
        "days": int(df["trade_date"].nunique()),
        "codes": int(df["code"].nunique()),
        "range": [df["trade_date"].min(), df["trade_date"].max()],
        "cv": cv,
        "holdout_2026": holdout,
    }
    (MODEL_DIR / f"{name}_meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"模型：{name}.pkl")
    print(f"数据：{meta['rows']:,} 行 / {meta['days']} 日 / {meta['codes']} 只 / {meta['range'][0]}~{meta['range'][1]}")
    print(f"CV IC 均值 {cv['ic_mean']:+.4f}，多空 {cv['ls_mean']:+.2%}/10日")
    print("特征重要性前 10:")
    print(imp.head(10).to_string())


if __name__ == "__main__":
    main()
