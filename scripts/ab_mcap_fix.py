#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""A/B：旧市值中性化 vs 正确市值中性化 —— 同一模型、同一时间切分下的日度 RankIC

【为什么这样做】
  不直接替换生产模型。先用完全相同的特征清单 / 参数 / 切分，只换 *_neutral 的算法，
  看「正确市值」到底有没有把信号救回来。没有提升就不动线上。

【防未来函数】
  - 按交易日切分，验证段与训练段之间留 PURGE=10 个交易日（target 是 10 日超额）。
  - 特征只用当日及以前可得的数据；total_mv 由 PIT 股本 × 当日收盘构成。
  - IC 按日横截面算，再对日取均值（不是把 10 日收益混成一条时间序列）。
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

with open(MODEL_DIR / "selected_features_training_data_fund.json", encoding="utf-8") as f:
    FEATURES = json.load(f)["features"]

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=100, max_depth=5,
    min_child_samples=10, subsample=0.7, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def daily_rank_ic(y_true: np.ndarray, y_pred: np.ndarray, dates: np.ndarray) -> float:
    ics = []
    for d in np.unique(dates):
        m = dates == d
        if m.sum() >= 20 and len(np.unique(y_pred[m])) > 1:
            ics.append(spearmanr(y_pred[m], y_true[m]).statistic)
    return float(np.nanmean(ics)) if ics else float("nan")


def evaluate(path: Path, label: str) -> dict:
    df = pd.read_parquet(path)
    df["trade_date"] = pd.to_datetime(df["trade_date"])
    df = df.dropna(subset=[TARGET]).sort_values("trade_date")
    dates = np.array(sorted(df["trade_date"].unique()))
    splitter = TimeSeriesSplit(n_splits=5)
    fold_ics, folds = [], []
    for tr_idx, va_idx in splitter.split(dates):
        va_dates = dates[va_idx]
        gap = dates[max(0, va_idx[0] - PURGE):va_idx[0]]
        train_dates = dates[tr_idx]
        if len(gap):
            train_dates = np.array([d for d in train_dates if d not in set(gap)])
        tr = df[df["trade_date"].isin(train_dates)]
        va = df[df["trade_date"].isin(va_dates)]
        if len(tr) < 2000 or len(va) < 300:
            continue
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(tr[FEATURES].astype(float), tr[TARGET].astype(float))
        pred = m.predict(va[FEATURES].astype(float))
        ic = daily_rank_ic(va[TARGET].values, pred, va["trade_date"].values)
        fold_ics.append(ic)
        folds.append({
            "val_start": str(pd.Timestamp(va_dates[0]).date()),
            "val_end": str(pd.Timestamp(va_dates[-1]).date()),
            "ic": round(ic, 5),
        })
    out = {
        "label": label,
        "folds": folds,
        "mean_ic": round(float(np.nanmean(fold_ics)), 5),
        "std_ic": round(float(np.nanstd(fold_ics)), 5),
        "positive_folds": int(sum(1 for x in fold_ics if x > 0)),
    }
    print(f"{label:10s} 平均日度RankIC={out['mean_ic']:+.4f}  折间std={out['std_ic']:.4f}  "
          f"正IC折={out['positive_folds']}/{len(fold_ics)}")
    for f in folds:
        print(f"    {f['val_start']}~{f['val_end']}: {f['ic']:+.4f}")
    return out


def main() -> None:
    old = evaluate(DATA / "training_data_fund_excess.parquet", "旧(脏市值)")
    new = evaluate(DATA / "training_data_fund_excess_v2.parquet", "新(正确市值)")
    diff = new["mean_ic"] - old["mean_ic"]
    verdict = "有提升" if diff > 0.002 else ("基本持平" if diff > -0.002 else "更差")
    print(f"\n结论：{verdict}（差 {diff:+.4f}；门槛 ±0.002）")
    report = ROOT / "data" / "processed_data" / "mcap_ab_report.json"
    report.write_text(json.dumps({"old": old, "new": new, "diff": diff, "verdict": verdict},
                                 ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"报告：{report.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
