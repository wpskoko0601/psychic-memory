#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""backfill_financials.py —— 回填业绩报表（新原料·第二类：财报超预期）

为什么做：技术因子已到信息上限（研究结论 data/flags/research_expand_verdict.json）。
财报是不同信息源，且 A 股存在盈余惯性（PEAD）。关键是**按公告日对齐**，
不能用报告期对齐——否则等于偷看未来（季报 4 月才披露，3 月底就该"知道"了）。

数据源：东财业绩报表 ak.stock_yjbb_em(date=报告期)，含"最新公告日期"。
落库：quant_data.db → 表 fin_report（主键 code+report_date，可重复跑）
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
CREATE TABLE IF NOT EXISTS fin_report (
  code          TEXT NOT NULL,
  report_date   TEXT NOT NULL,   -- 报告期（20240331）
  announce_date TEXT,            -- 最新公告日期（point-in-time 用这个）
  name          TEXT,
  eps           REAL,
  revenue       REAL,
  rev_yoy       REAL,
  rev_qoq       REAL,
  net_profit    REAL,
  np_yoy        REAL,            -- 净利润同比
  np_qoq        REAL,            -- 净利润环比
  roe           REAL,
  gross_margin  REAL,
  industry      TEXT,
  PRIMARY KEY (code, report_date)
)
"""


def quarters(start_year: int, end_year: int):
    out = []
    for y in range(start_year, end_year + 1):
        for md in ("0331", "0630", "0930", "1231"):
            out.append(f"{y}{md}")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", type=int, default=2022)
    ap.add_argument("--end", type=int, default=2026)
    a = ap.parse_args()

    con = sqlite3.connect(DB)
    con.execute(DDL)
    total = 0
    for q in quarters(a.start, a.end):
        if q > "20260930":
            continue
        t0 = time.time()
        try:
            df = ak.stock_yjbb_em(date=q)
        except Exception as e:  # noqa: BLE001
            print(f"  {q}: 失败 {type(e).__name__}: {str(e)[:80]}")
            continue
        if df is None or df.empty:
            print(f"  {q}: 空（未披露完？）")
            continue
        out = pd.DataFrame({
            "code": df["股票代码"].astype(str).str.zfill(6),
            "report_date": q,
            "announce_date": pd.to_datetime(df["最新公告日期"], errors="coerce").dt.strftime("%Y-%m-%d"),
            "name": df["股票简称"],
            "eps": pd.to_numeric(df["每股收益"], errors="coerce"),
            "revenue": pd.to_numeric(df["营业总收入-营业总收入"], errors="coerce"),
            "rev_yoy": pd.to_numeric(df["营业总收入-同比增长"], errors="coerce"),
            "rev_qoq": pd.to_numeric(df["营业总收入-季度环比增长"], errors="coerce"),
            "net_profit": pd.to_numeric(df["净利润-净利润"], errors="coerce"),
            "np_yoy": pd.to_numeric(df["净利润-同比增长"], errors="coerce"),
            "np_qoq": pd.to_numeric(df["净利润-季度环比增长"], errors="coerce"),
            "roe": pd.to_numeric(df["净资产收益率"], errors="coerce"),
            "gross_margin": pd.to_numeric(df["销售毛利率"], errors="coerce"),
            "industry": df["所处行业"].astype(str),
        })
        con.executemany(
            "INSERT OR REPLACE INTO fin_report VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            out.values.tolist())
        con.commit()
        total += len(out)
        print(f"  {q}: {len(out):>5} 行（{time.time()-t0:.0f}s）")

    n = con.execute("SELECT COUNT(*), COUNT(DISTINCT report_date), COUNT(DISTINCT code), "
                    "MIN(announce_date), MAX(announce_date) FROM fin_report").fetchone()
    print(f"\n落库：本次 {total:,} 行；表内 {n[0]:,} 行 / {n[1]} 期 / {n[2]} 只 / "
          f"公告日 {n[3]} ~ {n[4]}")
    con.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
