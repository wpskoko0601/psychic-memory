#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""重建市值表（daily_basic_v2）—— PIT 股本 × 当日不复权收盘

【为什么要重建】
  原 daily_basic 是错位的：2,243,700 行里 89 个“代码”其实是日期字符串，
  每个真实交易日只有 277 只真票；且数值与股本×收盘的秩相关只有 0.165（接近随机）。
  用它做市值中性化，等于拿随机数做回归残差。

【口径】
  total_mv = close × total_shares（PIT：只用该日之前已公告的股本）
  单位统一为「亿元」，与旧表的名字对齐，但量级以本脚本为准。
  float_mv 同样给出，便于以后换口径时对照。
  close 用 signal_quote.close（已核对为不复权价：000001 12.25 × 19.41亿股 ≈ 2378亿，与平安银行实际相符）。

【可复现】
  python scripts/rebuild_market_cap.py --start 2026-07-01 --end 2026-11-26
  幂等：同一 (code, trade_date) 覆盖写；表名固定 daily_basic_v2，不动旧表。
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"
SHARES = ROOT / "tsp_absorbed" / "parquet" / "financials" / "shares" / "part.parquet"
TABLE = "daily_basic_v2"


def load_shares() -> pd.DataFrame:
    if not SHARES.exists():
        sys.exit(f"找不到股本数据：{SHARES}")
    sh = pd.read_parquet(SHARES)
    sh["code"] = sh["symbol"].str.slice(0, 6)
    sh["announce_date"] = pd.to_datetime(sh["announce_date"], errors="coerce")
    sh["period_end"] = pd.to_datetime(sh["period_end"], errors="coerce")
    sh = sh.dropna(subset=["announce_date", "total_shares"])
    sh = sh.sort_values(["code", "announce_date", "period_end"])
    return sh[["code", "announce_date", "period_end", "total_shares", "float_shares"]]


def pit_shares(sh: pd.DataFrame, codes: pd.Series, day: str) -> pd.DataFrame:
    """取「该日之前已公告」的最新一条股本；同一天多条的，取 period_end 更大的。"""
    d = pd.Timestamp(day)
    s = sh[(sh.announce_date <= d) & (sh.code.isin(set(codes)))].copy()
    if s.empty:
        return s
    s = s.sort_values(["code", "announce_date", "period_end"]).groupby("code").tail(1)
    return s[["code", "total_shares", "float_shares"]]


def rebuild(db_path: Path, start: str, end: str, table: str = TABLE) -> pd.DataFrame:
    con = sqlite3.connect(db_path)
    quotes = pd.read_sql(
        "SELECT code, trade_date, close FROM signal_quote "
        "WHERE trade_date BETWEEN ? AND ? AND close IS NOT NULL AND close > 0",
        con, params=(start, end),
    )
    sh = load_shares()
    out = []
    for day, q in quotes.groupby("trade_date"):
        s = pit_shares(sh, q["code"], day)
        if s.empty:
            continue
        m = q.merge(s, on="code", how="left")
        m = m.dropna(subset=["total_shares"])
        m["total_mv"] = m["close"] * m["total_shares"] / 1e8   # 亿元
        m["float_mv"] = m["close"] * m["float_shares"] / 1e8
        m["source"] = "shares_x_close"
        out.append(m[["code", "trade_date", "total_mv", "float_mv", "source"]])
    if not out:
        sys.exit("没有任何可写入的市值行（检查日期区间与行情表）")
    df = pd.concat(out, ignore_index=True)
    df["built_at"] = pd.Timestamp.now().strftime("%Y-%m-%d %H:%M:%S")
    df.to_sql(table, con, if_exists="replace", index=False)
    con.execute(f'CREATE INDEX IF NOT EXISTS idx_{table}_date_code ON "{table}"(trade_date, code)')
    con.commit()
    con.close()
    return df


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DB))
    ap.add_argument("--start", required=True)
    ap.add_argument("--end", required=True)
    ap.add_argument("--table", default=TABLE)
    a = ap.parse_args()
    df = rebuild(Path(a.db), a.start, a.end, a.table)
    print(f"写入 {a.table}: {len(df)} 行 · {df.trade_date.nunique()} 个交易日 · {df.code.nunique()} 只")
    per = df.groupby("trade_date").size()
    print(f"每日只数 min/median/max = {per.min()}/{int(per.median())}/{per.max()}")
    q = df.total_mv.quantile([.05, .25, .5, .75, .95])
    print("市值分位(亿元):", {k: round(float(v), 1) for k, v in q.items()})


if __name__ == "__main__":
    main()
