"""按市值分层检验模型打分能力：全市场 / 前 500 / 前 277 / 剔除小盘。

目的：线上权威池只有 277 只且偏大盘，若模型在大盘股里没有区分度，就不能直接接线上。
数据：2024-07~2026-10 滚动样本外预测（tech_wf_preds.parquet）。
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
PREDS = DATA / "tech_wf_preds.parquet"
TARGET = "excess_ret_10d"


def ic_stats(sub: pd.DataFrame) -> tuple[float, float, float]:
    ics = []
    for _, day in sub.groupby("trade_date", sort=True):
        if len(day) < 30 or day["pred"].nunique() < 2:
            continue
        r = spearmanr(day["pred"], day[TARGET]).statistic
        if np.isfinite(r):
            ics.append(r)
    s = pd.Series(ics)
    return round(float(s.mean()), 4), round(float(s.mean() / s.std()), 2), round(float((s > 0).mean()), 3)


def spread(sub: pd.DataFrame) -> tuple[float, float]:
    """组内十分组的头尾 10 日超额差。"""
    rows = []
    for _, day in sub.groupby("trade_date", sort=True):
        if len(day) < 50:
            continue
        q = pd.qcut(day["pred"].rank(method="first"), 10, labels=False)
        rows.append(day[TARGET].groupby(q).mean())
    m = pd.DataFrame(rows).mean()
    return round(float(m.iloc[-1]), 4), round(float(m.iloc[0]), 4)


def main() -> None:
    df = pd.read_parquet(PREDS)
    df["trade_date"] = df["trade_date"].astype(str)

    groups = {
        "全市场": df,
        "市值前 500": df[df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform(lambda s: s.nlargest(500).min())],
        "市值前 277": df[df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform(lambda s: s.nlargest(277).min())],
        "市值前 1000": df[df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform(lambda s: s.nlargest(1000).min())],
        "大中盘（剔除后 50%）": df[df["total_mv"] >= df.groupby("trade_date")["total_mv"].transform("median")],
    }

    rows = []
    for name, sub in groups.items():
        ic, icir, pos = ic_stats(sub)
        q9, q0 = spread(sub)
        rows.append({"universe": name, "rows": int(len(sub)), "avg_per_day": int(len(sub) / sub["trade_date"].nunique()),
                     "ic": ic, "icir": icir, "positive_day": pos, "q9": q9, "q0": q0, "q9_q0": round(q9 - q0, 4)})

    tab = pd.DataFrame(rows)
    print(tab.to_string(index=False))
    (DATA / "universe_ic_check.json").write_text(
        json.dumps(tab.to_dict("records"), ensure_ascii=False, indent=2), encoding="utf-8")
    print("报告：data/processed_data/universe_ic_check.json")


if __name__ == "__main__":
    main()
