"""标签口径 A/B：原始超额收益 vs 每日截面百分位排名（同一模型参数、同一切分）。

测试集固定 2026-01 之后（训练截至 2025-12-20，隔离 10 日），比较 IC、十分组单调性、
头部（Q9）与尾部（Q0）实现超额。
"""
from __future__ import annotations

import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
PATH = DATA / "training_tech_2024_2026.parquet"
TARGET = "excess_ret_10d"

PARAMS = dict(
    n_estimators=300, learning_rate=0.01, num_leaves=63, max_depth=5,
    min_child_samples=20, subsample=0.8, colsample_bytree=0.8,
    reg_alpha=0.1, reg_lambda=1.0, random_state=42, n_jobs=-1, verbosity=-1,
)


def decile(df: pd.DataFrame) -> pd.Series:
    rows = []
    for _, day in df.groupby("trade_date", sort=True):
        day = day.dropna(subset=["pred", TARGET])
        if len(day) < 100:
            continue
        q = pd.qcut(day["pred"].rank(method="first"), 10, labels=False)
        rows.append(day[TARGET].groupby(q).mean())
    return pd.DataFrame(rows).mean()


def ic_by_day(df: pd.DataFrame) -> pd.Series:
    out = {}
    for d, day in df.groupby("trade_date", sort=True):
        s = day[["pred", TARGET]].dropna()
        if len(s) < 50 or s["pred"].nunique() < 2:
            continue
        out[d] = spearmanr(s["pred"], s[TARGET]).statistic
    return pd.Series(out).dropna()


def main() -> None:
    df = pd.read_parquet(PATH)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.dropna(subset=[TARGET]).sort_values(["trade_date", "code"]).reset_index(drop=True)
    feats = [c for c in df.columns if c not in ("trade_date", "code", TARGET)]

    pct = df.groupby("trade_date")[TARGET].rank(pct=True, method="average")
    df["rank_label"] = pct - 0.5

    train = df["trade_date"] <= "2025-12-20"
    test_mask = df["trade_date"] >= "2026-01-01"

    rows = []
    for name, y in [("原始超额", TARGET), ("每日百分位", "rank_label")]:
        m = lgb.LGBMRegressor(**PARAMS)
        m.fit(df.loc[train, feats].astype("float32"), df.loc[train, y].astype("float32"))
        test = df.loc[test_mask, ["trade_date", "code", TARGET]].copy()
        test["pred"] = m.predict(df.loc[test_mask, feats].astype("float32"))
        ics = ic_by_day(test)
        dec = decile(test)
        top = float(dec.iloc[-1])
        bot = float(dec.iloc[0])
        ls = top - bot
        q = pd.to_datetime(ics.index).to_period("Q")
        row = {
            "label": name,
            "ic_mean": round(float(ics.mean()), 4),
            "icir": round(float(ics.mean() / ics.std()), 2),
            "positive_day": round(float((ics > 0).mean()), 3),
            "q9": round(top, 4), "q0": round(bot, 4), "q9_q0": round(ls, 4),
            "deciles": [round(float(x), 4) for x in dec.values],
            "ic_by_quarter": {str(k): round(float(v), 4) for k, v in ics.groupby(q).mean().items()},
        }
        rows.append(row)
        print(f"{name}: IC={row['ic_mean']:+.4f} ICIR={row['icir']} 正日={row['positive_day']:.1%} "
              f"Q9={top:+.3%} Q0={bot:+.3%} 多空={ls:+.3%} 分季={row['ic_by_quarter']}")
        print("   十分组: " + " ".join(f"{x:+.2f}" for x in dec.values))

    out = DATA / "target_ab_2026.json"
    out.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告：{out}")


if __name__ == "__main__":
    main()
