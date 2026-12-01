#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用正确市值重算训练集的中性化特征，并对比新旧中性化列的预测力（日度 RankIC）

【背景】
  training_data_fund_excess.parquet 的 14 个 *_neutral 列，是用旧 daily_basic 算的；
  旧表的 total_mv 与「股本×收盘」秩相关仅 0.165（错位），等于拿随机数做回归残差。
  本脚本用 daily_basic_v2（PIT 股本 × 不复权收盘）重算，公式与
  scripts/feature_pipeline.market_cap_neutralize 完全一致：
    log(mcap+1) 单变量 Ridge(alpha=1.0) 残差；缺失回填原值。
  行业中性化这一步在训练集里从未生效（industry_sw1 覆盖率 0），本脚本如实跳过并标注。

【产出】
  data/processed_data/training_data_fund_excess_v2.parquet
  终端打印：每个中性化列的「旧 IC / 新 IC」对比（日度 Spearman，target=excess_ret_10d）

【可复现】
  python scripts/rebuild_neutral_features.py
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.linear_model import Ridge

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"
SRC = ROOT / "data" / "processed_data" / "training_data_fund_excess.parquet"
DST = ROOT / "data" / "processed_data" / "training_data_fund_excess_v2.parquet"
TARGET = "excess_ret_10d"

NEUTRAL_COLS = [
    "pe_ttm", "pb_lf", "ps_ttm", "pcf_ttm",
    "roe", "roa", "net_margin", "op_margin",
    "revenue_yoy", "profit_yoy", "dividend_yield",
    "momentum_20", "ma_position_20", "volatility_20", "amount_ratio_5_20",
]


def mcap_neutralize(factor: pd.Series, mcap: pd.Series) -> pd.Series:
    """与 feature_pipeline.market_cap_neutralize 同口径。"""
    df = pd.DataFrame({"factor": factor, "log_mcap": np.log(mcap + 1)}).dropna()
    if len(df) < 20:
        return factor.astype(float)
    reg = Ridge(alpha=1.0)
    reg.fit(df[["log_mcap"]].values, df["factor"].values)
    res = df["factor"].values - reg.predict(df[["log_mcap"]].values)
    return pd.Series(res, index=df.index).reindex(factor.index).fillna(factor)


def daily_ic(df: pd.DataFrame, col: str, target: str) -> float:
    ics = []
    for _, g in df.groupby("trade_date"):
        s = g[[col, target]].dropna()
        if len(s) >= 20 and s[col].nunique() > 1:
            ics.append(spearmanr(s[col], s[target]).statistic)
    return float(np.nanmean(ics)) if ics else float("nan")


def main() -> None:
    import sqlite3
    con = sqlite3.connect(DB)
    mc = pd.read_sql(
        "SELECT code, trade_date, total_mv FROM daily_basic_v2",
        con,
    )
    con.close()

    df = pd.read_parquet(SRC)
    df["trade_date"] = pd.to_datetime(df["trade_date"]).dt.strftime("%Y-%m-%d")
    mc["trade_date"] = pd.to_datetime(mc["trade_date"]).dt.strftime("%Y-%m-%d")
    df = df.merge(mc, on=["code", "trade_date"], how="left", suffixes=("_old", ""))
    df = df.rename(columns={"total_mv_old": "total_mv_bad"})

    cov = df["total_mv"].notna().mean()
    print(f"新市值覆盖 {cov:.1%}（{df['total_mv'].notna().sum()}/{len(df)} 行）")
    if cov < 0.8:
        raise SystemExit("新市值覆盖不足 80%，停止（先查 daily_basic_v2 与日期对齐）")

    # 逐日重算；行业列全空 ⇒ 行业中性化不生效，如实跳过
    new_cols = {}
    for date, idx in df.groupby("trade_date").groups.items():
        sub = df.loc[idx]
        for f in NEUTRAL_COLS:
            if f not in df.columns:
                continue
            col = f + "_neutral_v2"
            if col not in new_cols:
                new_cols[col] = pd.Series(np.nan, index=df.index, dtype=float)
            new_cols[col].loc[idx] = mcap_neutralize(sub[f], sub["total_mv"])
    for c, s in new_cols.items():
        df[c] = s

    # IC 对比（只用 target 非空的样本，避免未来函数：IC 仅用于诊断，不参与训练）
    print("\n列名                       旧IC      新IC     提升")
    for f in NEUTRAL_COLS:
        old, new = f + "_neutral", f + "_neutral_v2"
        if old not in df.columns or new not in df.columns:
            continue
        io, inew = daily_ic(df, old, TARGET), daily_ic(df, new, TARGET)
        print(f"{f:26s} {io: .4f}   {inew: .4f}   {inew - io:+.4f}")

    # 训练用：把 *_neutral 替换为 *_neutral_v2，并保留 columns 顺序
    for f in NEUTRAL_COLS:
        old, new = f + "_neutral", f + "_neutral_v2"
        if new in df.columns:
            df[old] = df[new]
    df = df.drop(columns=[c for c in df.columns if c.endswith("_neutral_v2")])
    df["total_mv_source"] = "shares_x_close_v2"
    df.to_parquet(DST, index=False)
    print(f"\n已写入 {DST.relative_to(ROOT)} · {len(df)} 行 · {df['trade_date'].nunique()} 个交易日")


if __name__ == "__main__":
    main()
