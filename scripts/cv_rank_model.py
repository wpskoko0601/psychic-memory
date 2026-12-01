"""三年技术面 + 排名标签模型的 5 折时间序列 CV（按交易日切分，隔离 10 日）。

用于判断模型是否在全区间稳定，而非只在 2026 单点有效。
"""
from __future__ import annotations

import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.model_selection import TimeSeriesSplit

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


def deciles(df: pd.DataFrame) -> np.ndarray:
    rows = []
    for _, day in df.groupby("trade_date", sort=True):
        day = day.dropna(subset=["pred", TARGET])
        if len(day) < 100:
            continue
        q = pd.qcut(day["pred"].rank(method="first"), 10, labels=False)
        rows.append(day[TARGET].groupby(q).mean())
    return pd.DataFrame(rows).mean().values


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]
    df["rank_label"] = df.groupby("trade_date")[TARGET].rank(pct=True, method="average") - 0.5

    uniq = np.array(sorted(df["trade_date"].unique()))
    folds = []
    for i, (tr_idx, va_idx) in enumerate(TimeSeriesSplit(n_splits=5).split(uniq), 1):
        va_dates, tr_dates = uniq[va_idx], uniq[tr_idx]
        purge = set(uniq[max(0, va_idx[0] - PURGE):va_idx[0]])
        tr_dates = np.array([d for d in tr_dates if d not in purge])
        tr = df["trade_date"].isin(tr_dates).values
        va = df["trade_date"].isin(va_dates).values
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(df.loc[tr, feats].astype("float32"), df.loc[tr, "rank_label"].astype("float32"))
        sub = df.loc[va, ["trade_date", "code", TARGET]].copy()
        sub["pred"] = m.predict(df.loc[va, feats].astype("float32"))
        ics = {}
        for d, day in sub.groupby("trade_date"):
            s = day[["pred", TARGET]].dropna()
            if len(s) < 50:
                continue
            ics[d] = spearmanr(s["pred"], s[TARGET]).statistic
        ic_s = pd.Series(ics).dropna()
        dec = deciles(sub)
        folds.append({
            "fold": i, "range": f"{va_dates[0]}~{va_dates[-1]}",
            "ic": round(float(ic_s.mean()), 4),
            "icir": round(float(ic_s.mean() / ic_s.std()), 2),
            "positive_day": round(float((ic_s > 0).mean()), 3),
            "q9": round(float(dec[-1]), 4), "q0": round(float(dec[0]), 4),
            "q9_q0": round(float(dec[-1] - dec[0]), 4),
        })
        print(f"折{i} {va_dates[0]}~{va_dates[-1]}: IC={folds[-1]['ic']:+.4f} ICIR={folds[-1]['icir']} "
              f"正日={folds[-1]['positive_day']:.1%} Q9={dec[-1]:+.2%} Q0={dec[0]:+.2%} 多空={dec[-1]-dec[0]:+.2%}")

    ics = [f["ic"] for f in folds]
    ls = [f["q9_q0"] for f in folds]
    print(f"\n5 折 IC 均值={np.mean(ics):+.4f} std={np.std(ics):.4f} 正折={sum(1 for x in ics if x > 0)}/5")
    print(f"5 折多空均值={np.mean(ls):+.2%}/10日 正折={sum(1 for x in ls if x > 0)}/5")

    out = DATA / "rank_model_cv.json"
    out.write_text(json.dumps({"folds": folds, "ic_mean": round(float(np.mean(ics)), 4),
                               "ic_std": round(float(np.std(ics)), 4),
                               "ls_mean": round(float(np.mean(ls)), 4)}, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    print(f"报告：{out}")


if __name__ == "__main__":
    main()
