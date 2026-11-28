#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""market_state.py —— 市场状态的唯一口径（全市场 shadow_quote）

为什么必须只有一处
------------------
阈值 48% 是在**全市场**上涨家数占比分布上定的。用候选池（277 只）算出来同一天
会差 50 多个百分点（2026-11-27：池内 40.0% vs 全市场 95.9%），等于拿错尺子量。
本模块被三处共用，任何地方都不许再写一套：
  · scripts/daily_selection.py      —— 每日生产，写 data/flags/market_gate.json
  · scripts/backfill_gate_history.py —— 历史回填，写 market_gate_history.json
  · 前端只读接口结果，不自己算

口径
----
  breadth    = 当日前收→今收上涨的股票数 / 有数据股票数（每只按自身上一交易日算）
  dispersion = 当日 5 日收益（close/close[-5]-1）的横截面标准差
  gate       = breadth >= 0.48 → trade，否则 watch
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

import numpy as np
import pandas as pd

GATE_BREADTH = 0.48     # 2024-2025 全市场上涨占比中位数；2026 样本外：出手 96/208 日，
                        # 每 5 日净超额 +1.58%（t=2.35）vs 全出手 +0.87%
MIN_SAMPLE = 500        # 当日有数据股票少于 500 只 → 视为数据不完整，不判定


def states_from_frame(df: pd.DataFrame, min_sample: int = MIN_SAMPLE) -> dict:
    """从 (trade_date, code, close) 明细算逐日市场状态。

    Returns: {trade_date(str): {"breadth": float, "dispersion": float, "n": int}}
    """
    if df is None or df.empty:
        return {}
    df = df[["trade_date", "code", "close"]].copy()
    df["trade_date"] = df["trade_date"].astype(str)
    df = df.sort_values(["code", "trade_date"])
    df["_r1"] = df.groupby("code")["close"].pct_change()
    df["_r5"] = df.groupby("code")["close"].pct_change(5)

    out: dict[str, dict] = {}
    for d, g in df.groupby("trade_date"):
        cur = g.dropna(subset=["_r1"])
        n = int(len(cur))
        if n < min_sample:
            continue
        out[str(d)] = {
            "breadth": float((cur["_r1"] > 0).mean()),
            "dispersion": float(cur["_r5"].std()),
            "n": n,
        }
    return out


def load_quotes(db_path: Path | str, date_from: str, date_to: str) -> pd.DataFrame:
    """取全市场日线（shadow_quote），给 states_from_frame 用。"""
    conn = sqlite3.connect(str(db_path))
    try:
        return pd.read_sql_query(
            "select trade_date, code, close from shadow_quote "
            "where trade_date >= ? and trade_date <= ? and close > 0",
            conn, params=(str(date_from), str(date_to)))
    finally:
        conn.close()


def market_state(target_date, db_path: Path | str, days: int = 12) -> dict:
    """单日市场状态：回溯 days 个交易日算好上涨占比与分化。

    Returns: {"breadth","dispersion","n","state_date"}；数据不足时 breadth=NaN。
    """
    conn = sqlite3.connect(str(db_path))
    try:
        ds = [r[0] for r in conn.execute(
            "select distinct trade_date from shadow_quote where trade_date <= ? "
            "order by trade_date desc limit ?", (str(target_date), int(days)))]
    finally:
        conn.close()
    if not ds:
        return {"breadth": float("nan"), "dispersion": float("nan"), "n": 0, "state_date": None}
    df = load_quotes(db_path, min(ds), max(ds))
    states = states_from_frame(df)
    top = str(ds[0])
    if top not in states:
        n = int((df["trade_date"].astype(str) == top).sum()) if not df.empty else 0
        return {"breadth": float("nan"), "dispersion": float("nan"), "n": n, "state_date": top}
    s = states[top]
    return {"breadth": s["breadth"], "dispersion": s["dispersion"],
            "n": s["n"], "state_date": top}


def gate_action(breadth) -> str:
    """上涨占比 → trade / watch / unknown。"""
    try:
        b = float(breadth)
    except (TypeError, ValueError):
        return "unknown"
    if not np.isfinite(b):
        return "unknown"
    return "trade" if b >= GATE_BREADTH else "watch"
