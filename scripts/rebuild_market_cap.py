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


def rebuild(db_path: Path, start: str, end: str, table: str = TABLE, incremental: bool = False) -> pd.DataFrame:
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
    if incremental:
        # 【2026-12-11】增量口径：只重写本次覆盖的日期，不碰历史。
        #   原实现 if_exists="replace" 会把整表替换成"本次窗口" ⇒ 日更里一跑，
        #   历史市值就只剩最近几天，回测/训练会瞬间失真且不报错。
        exists = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone()
        if exists:
            days = sorted(df["trade_date"].unique())
            con.executemany(f'DELETE FROM "{table}" WHERE trade_date = ?', [(d,) for d in days])
            con.commit()
            df.to_sql(table, con, if_exists="append", index=False)
        else:
            df.to_sql(table, con, if_exists="replace", index=False)
    else:
        df.to_sql(table, con, if_exists="replace", index=False)
    con.execute(f'CREATE INDEX IF NOT EXISTS idx_{table}_date_code ON "{table}"(trade_date, code)')
    con.commit()
    con.close()
    return df


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=str(DB))
    ap.add_argument("--start")
    ap.add_argument("--end")
    ap.add_argument("--table", default=TABLE)
    ap.add_argument("--incremental", action="store_true",
                    help="增量：从表内最新日期（回退 5 天重叠）补到行情表最新日期，只重写这些日子")
    a = ap.parse_args()

    if a.incremental:
        con = sqlite3.connect(a.db)
        cur_max = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (a.table,)
        ).fetchone()
        latest = None
        if cur_max:
            latest = con.execute(f'SELECT MAX(trade_date) FROM "{a.table}"').fetchone()[0]
        quote_max = con.execute("SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
        con.close()
        if not quote_max:
            sys.exit("signal_quote 没有数据，无法增量重建")
        start = a.start or latest or "2026-09-01"
        # 回退 3 天重叠：行情源偶尔补录/修正前几日的收盘价，重叠几天才能把修正吃进来
        start_ts = pd.Timestamp(start) - pd.Timedelta(days=5)
        start = start_ts.strftime("%Y-%m-%d")
        end = a.end or quote_max
        if start > end:
            print(f"无需重建：市值表已到 {start}，行情最新 {end}")
            return
        df = rebuild(Path(a.db), start, end, a.table, incremental=True)
    else:
        if not a.start or not a.end:
            sys.exit("全量重建需同时给 --start 与 --end；日更请用 --incremental")
        df = rebuild(Path(a.db), a.start, a.end, a.table, incremental=False)

    print(f"写入 {a.table}: {len(df)} 行 · {df.trade_date.nunique()} 个交易日 · {df.code.nunique()} 只")
    per = df.groupby("trade_date").size()
    print(f"每日只数 min/median/max = {per.min()}/{int(per.median())}/{per.max()}")
    q = df.total_mv.quantile([.05, .25, .5, .75, .95])
    print("市值分位(亿元):", {k: round(float(v), 1) for k, v in q.items()})


if __name__ == "__main__":
    main()
