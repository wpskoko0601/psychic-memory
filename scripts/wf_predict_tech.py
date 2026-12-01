"""滚动样本外预测（expanding window，每 3 个月重训一次）。

输出 data/processed_data/tech_wf_preds.parquet：trade_date, code, pred, excess_ret_10d, total_mv
用途：给组合层回测提供连续的、无未来信息的预测序列。
"""
from __future__ import annotations

from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
PATH = DATA / "training_tech_2024_2026.parquet"
TARGET = "excess_ret_10d"
PURGE = 10

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=63, max_depth=5,
    min_child_samples=20, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)

# 首个训练窗口结束日，之后每 3 个月往前推
START_TRAIN_END = "2024-06-30"
STEP_DAYS = 63


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    df["rank_label"] = df.groupby("trade_date")[TARGET].rank(pct=True, method="average") - 0.5
    dates = np.array(sorted(df["trade_date"].unique()))
    print(f"数据 {len(df):,} 行 / {len(dates)} 日 / 特征 {len(feats)}")

    out = []
    i = int(np.searchsorted(dates, START_TRAIN_END))
    while i < len(dates) - 1:
        test_start = dates[i + 1]
        j = min(i + STEP_DAYS, len(dates) - 1)
        test_end = dates[j]
        purge = set(dates[max(0, i + 1 - PURGE):i + 1])
        tr_dates = [d for d in dates[: i + 1] if d not in purge]
        tr = df["trade_date"].isin(tr_dates).values
        te = df["trade_date"].isin(dates[i + 1: j + 1]).values
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(df.loc[tr, feats].astype("float32"), df.loc[tr, "rank_label"].astype("float32"))
        part = df.loc[te, ["trade_date", "code", TARGET, "total_mv"]].copy()
        part["pred"] = m.predict(df.loc[te, feats].astype("float32"))
        out.append(part)
        print(f"  训练至 {dates[i]} → 预测 {test_start}~{test_end} ({te.sum():,} 行)", flush=True)
        i = j

    preds = pd.concat(out, ignore_index=True)
    path = DATA / "tech_wf_preds.parquet"
    preds.to_parquet(path, index=False)
    print(f"写出 {path}: {len(preds):,} 行 / {preds['trade_date'].nunique()} 日")


if __name__ == "__main__":
    main()
