#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""特征集 A/B：旧市值中性 / 新市值中性 / 去掉全部中性列（只用原始因子）

同一模型参数（固定 300 棵，不用早停）、同一「按日期切分 + 隔离 10 日」的 5 折，
只换特征集，看哪一套在样本外最稳。

判据：5 折日度 RankIC 的均值 / 标准差 / 正 IC 折数，以及最近一折（10-20 之后）。
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
import lightgbm as lgb
from scipy.stats import spearmanr
from sklearn.model_selection import TimeSeriesSplit

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
TARGET = "excess_ret_10d"
PURGE = 10

FEATURES = json.loads((MODEL_DIR / "selected_features_training_data_fund.json").read_text(encoding="utf-8"))["features"]
RAW_ONLY = [f for f in FEATURES if not f.endswith("_neutral")]

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=100, max_depth=5,
    min_child_samples=10, subsample=0.7, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def run(path: Path, feats: list[str], label: str) -> dict:
    df = pd.read_parquet(path)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    dates = df["trade_date"]
    uniq = np.array(sorted(dates.unique()))
    ics, last = [], None
    for tr_idx, va_idx in TimeSeriesSplit(n_splits=5).split(uniq):
        va_dates, tr_dates = uniq[va_idx], uniq[tr_idx]
        purge = set(uniq[max(0, va_idx[0] - PURGE):va_idx[0]])
        tr_dates = np.array([d for d in tr_dates if d not in purge])
        tr = dates.isin(pd.Index(tr_dates)).values
        va = dates.isin(pd.Index(va_dates)).values
        if tr.sum() < 1000 or va.sum() < 200:
            continue
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(df.loc[tr, feats].astype(float), df.loc[tr, TARGET].astype(float))
        pred = m.predict(df.loc[va, feats].astype(float))
        y = df.loc[va, TARGET].values
        d = dates[va].values
        day_ics = [spearmanr(pred[d == x], y[d == x]).statistic
                   for x in np.unique(d)
                   if (d == x).sum() >= 20 and len(np.unique(pred[d == x])) > 1]
        ic = float(np.nanmean(day_ics))
        ics.append(ic)
        last = {"range": f"{va_dates[0]}~{va_dates[-1]}", "ic": round(ic, 4)}
    out = {
        "label": label,
        "features": len(feats),
        "mean_ic": round(float(np.nanmean(ics)), 4),
        "std": round(float(np.nanstd(ics)), 4),
        "positive": sum(1 for x in ics if x > 0),
        "folds": len(ics),
        "last_fold": last,
    }
    print(f"{label:16s} 特征{out['features']:>3d}  均值IC={out['mean_ic']:+.4f}  std={out['std']:.4f}  "
          f"正折={out['positive']}/{out['folds']}  最近折={last['range']} {last['ic']:+.4f}")
    return out


def main() -> None:
    rows = [
        run(DATA / "training_data_fund_excess.parquet", FEATURES, "旧·全特征"),
        run(DATA / "training_data_fund_excess_v2.parquet", FEATURES, "新·全特征"),
        run(DATA / "training_data_fund_excess.parquet", RAW_ONLY, "旧·去中性"),
        run(DATA / "training_data_fund_excess_v2.parquet", RAW_ONLY, "新·去中性"),
    ]
    (DATA / "feature_set_ab.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告：{(DATA / 'feature_set_ab.json').relative_to(ROOT)}")


if __name__ == "__main__":
    main()
