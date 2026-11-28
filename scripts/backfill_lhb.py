#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""backfill_lhb.py —— 回填龙虎榜明细（新原料·第一类）

为什么做：现有 13 个技术因子全部来自价格/成交量的变换，同族信息重复。
龙虎榜是"谁在买"的席位数据（游资/机构净买额），与价格因子正交，
是扩样本判定后唯一还有希望的方向（研究结论见 data/flags/research_expand_verdict.json）。

用法：python scripts/backfill_lhb.py --start 2023-01-01 --end 2026-11-26
落库：quant_data.db → 表 lhb_detail（主键 trade_date+code+reason，可重复跑，幂等）
"""
import argparse
import sqlite3
import sys
import time
from pathlib import Path

import akshare as ak
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"

DDL = """
CREATE TABLE IF NOT EXISTS lhb_detail (
  trade_date TEXT NOT NULL,
  code       TEXT NOT NULL,
  name       TEXT,
  net_buy    REAL,      -- 龙虎榜净买额
  buy        REAL,
  sell       REAL,
  amount     REAL,      -- 龙虎榜成交额
  pct        REAL,      -- 当日涨跌幅
  close      REAL,
  reason     TEXT,      -- 上榜原因
  PRIMARY KEY (trade_date, code, reason)
)
"""


def fetch(year: int) -> pd.DataFrame:
    t0 = time.time()
    df = ak.stock_lhb_detail_em(start_date=f"{year}0101", end_date=f"{year}1231")
    if df is None or df.empty:
        print(f"  {year}: 无数据")
        return pd.DataFrame()
    out = pd.DataFrame({
        "trade_date": pd.to_datetime(df["上榜日"]).dt.strftime("%Y-%m-%d"),
        "code": df["代码"].astype(str).str.zfill(6),
        "name": df["名称"],
        "net_buy": pd.to_numeric(df["龙虎榜净买额"], errors="coerce"),
        "buy": pd.to_numeric(df["龙虎榜买入额"], errors="coerce"),
        "sell": pd.to_numeric(df["龙虎榜卖出额"], errors="coerce"),
        "amount": pd.to_numeric(df["龙虎榜成交额"], errors="coerce"),
        "pct": pd.to_numeric(df["涨跌幅"], errors="coerce"),
        "close": pd.to_numeric(df["收盘价"], errors="coerce"),
        "reason": df["上榜原因"].astype(str),
    })
    print(f"  {year}: {len(out):,} 行 / {out['trade_date'].nunique()} 日 / "
          f"{out['code'].nunique()} 只（{time.time()-t0:.0f}s）")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", default="2023")
    ap.add_argument("--end", default="2026")
    a = ap.parse_args()
    years = list(range(int(a.start[:4]), int(a.end[:4]) + 1))

    con = sqlite3.connect(DB)
    con.execute(DDL)
    total = 0
    for y in years:
        df = fetch(y)
        if df.empty:
            continue
        rows = df.values.tolist()
        con.executemany(
            "INSERT OR REPLACE INTO lhb_detail "
            "(trade_date,code,name,net_buy,buy,sell,amount,pct,close,reason) "
            "VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
        con.commit()
        total += len(df)
    n = con.execute("SELECT COUNT(*), COUNT(DISTINCT trade_date), COUNT(DISTINCT code), "
                    "MIN(trade_date), MAX(trade_date) FROM lhb_detail").fetchone()
    print(f"\n落库完成：本次 {total:,} 行；表内合计 {n[0]:,} 行 / "
          f"{n[1]} 个交易日 / {n[2]} 只 / {n[3]} ~ {n[4]}")
    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
