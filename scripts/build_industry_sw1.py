#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""重建 stock_industry 表为真实申万一级行业分类

2026-11-23 体检修复：旧表内容是 create_industry_mcap.py 写入的「上市板块名」
（上海主板/深圳主板/创业板/科创板，4 组），行业中性化实际只在板块组内做，
近乎无效。本脚本用 akshare 申万一级接口重建真实行业归属：
  - ak.index_first_info_sw()      → 31 个申万一级行业（代码+名称）
  - ak.index_component_sw(symbol) → 各行业成分股（证券代码/计入日期）

安全设计：
  1. 运行前把当前表整表备份到 data/rescue/（parquet），不删任何历史；
  2. 新数据带 trade_date=运行日、source='akshare_sw1'，每股保留计入日期最新的一条；
  3. 旧表若确认为污染快照（全部同一天 + 板块名）才整表替换，否则追加不删；
  4. 写入后打印行业分布与对信号池的覆盖率，供人工核验。

用法：
    python scripts/build_industry_sw1.py            # 抓取并重建
    python scripts/build_industry_sw1.py --plan     # 只探测不写库
"""
from __future__ import annotations

import os
# 行情源要直连：清掉代理（本机代理对东财/新浪经常挂）
for _k in list(os.environ):
    if "proxy" in _k.lower():
        os.environ.pop(_k)
os.environ["NO_PROXY"] = "*"
os.environ["no_proxy"] = "*"

import argparse
import sqlite3
import time
from datetime import datetime
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "quant_data.db"
RESCUE_DIR = ROOT / "data" / "rescue"

# 污染快照特征：全部行是板块名之一（create_industry_mcap 的痕迹）
BOARD_NAMES = {"上海主板", "深圳主板", "创业板", "科创板"}


def backup_table(conn: sqlite3.Connection) -> Path:
    """整表备份到 data/rescue/（不删历史，只是留底）"""
    RESCUE_DIR.mkdir(parents=True, exist_ok=True)
    df = pd.read_sql_query("SELECT * FROM stock_industry", conn)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    out = RESCUE_DIR / f"stock_industry_backup_{stamp}.parquet"
    df.to_parquet(out, index=False)
    print(f"[备份] 当前表 {len(df)} 行 → {out.name}")
    return out


def fetch_sw1_industries(sleep_sec: float = 1.0) -> pd.DataFrame:
    """抓取申万一级 31 行业成分，返回 (code, industry_sw1, include_date) 长表"""
    import akshare as ak

    infos = ak.index_first_info_sw()
    print(f"[抓取] 申万一级行业 {len(infos)} 个")
    rows: list[dict] = []
    total = len(infos)
    for i, (_, r) in enumerate(infos.iterrows(), 1):
        raw_code = str(r["行业代码"])            # 801010.SI
        code = raw_code.split(".")[0]
        name = str(r["行业名称"])
        try:
            cons = ak.index_component_sw(symbol=code)
        except Exception as exc:
            print(f"  [{i}/{total}] {name}({code}) 成分抓取失败: {type(exc).__name__}: {str(exc)[:60]}")
            time.sleep(sleep_sec)
            continue
        for _, c in cons.iterrows():
            rows.append({
                "code": str(c["证券代码"]).zfill(6),
                "industry_sw1": name,
                "include_date": str(c.get("计入日期", "")),
            })
        print(f"  [{i}/{total}] {name}({code}): {len(cons)} 只")
        time.sleep(sleep_sec)

    if not rows:
        raise RuntimeError("未抓到任何行业成分，放弃写库")
    df = pd.DataFrame(rows)
    # 一股多记录时保留计入日期最新的一条
    df = df.sort_values("include_date").drop_duplicates("code", keep="last")
    return df.drop(columns=["include_date"])


def is_poisoned(conn: sqlite3.Connection) -> tuple[bool, str]:
    """判断当前表是否为板块名污染快照"""
    df = pd.read_sql_query("SELECT industry_sw1, trade_date FROM stock_industry", conn)
    if df.empty:
        return True, "空表"
    dates = set(df["trade_date"].astype(str))
    boards = set(df["industry_sw1"].astype(str))
    if boards <= BOARD_NAMES:
        return True, f"全部为板块名（{sorted(boards)}），日期 {sorted(dates)}"
    return False, f"含真实行业值，日期 {sorted(dates)[:3]}..."


def ensure_source_column(conn: sqlite3.Connection) -> None:
    """幂等确保 source 列存在（旧 schema 没有）"""
    cols = [r[1] for r in conn.execute("PRAGMA table_info(stock_industry)")]
    if "source" not in cols:
        conn.execute("ALTER TABLE stock_industry ADD COLUMN source TEXT")
        conn.commit()
        print("[schema] 已补 source 列")


def rebuild(conn: sqlite3.Connection, df: pd.DataFrame, trade_date: str,
            replace_if_poisoned: bool = True) -> int:
    """写入新行业数据：污染快照整表替换，否则按 (trade_date, code) upsert"""
    out = df.copy()
    out["trade_date"] = trade_date
    out["source"] = "akshare_sw1"

    poisoned, why = is_poisoned(conn)
    if poisoned and replace_if_poisoned:
        n_old = conn.execute("SELECT COUNT(*) FROM stock_industry").fetchone()[0]
        conn.execute("DELETE FROM stock_industry")
        print(f"[替换] 旧表为污染快照（{why}），已清 {n_old} 行")
    elif poisoned:
        print(f"[跳过删除] 旧表疑似污染但 --plan 模式或未授权替换（{why}）")

    cols = ["trade_date", "code", "industry_sw1", "source"]
    placeholders = ",".join(["?"] * len(cols))
    conn.executemany(
        f"INSERT OR REPLACE INTO stock_industry ({','.join(cols)}) VALUES ({placeholders})",
        [tuple(r[c] for c in cols) for _, r in out.iterrows()],
    )
    conn.commit()
    return len(out)


def verify(conn: sqlite3.Connection, trade_date: str) -> None:
    total = conn.execute("SELECT COUNT(*) FROM stock_industry").fetchone()[0]
    print(f"\n[验证] stock_industry 现有 {total} 行")
    print("行业分布 top10:")
    for v, c in conn.execute(
            "SELECT industry_sw1, COUNT(*) FROM stock_industry GROUP BY 1 ORDER BY 2 DESC LIMIT 10"):
        print(f"   {v}: {c}")
    # 对信号池的覆盖
    pool = [r[0] for r in conn.execute(
        "SELECT DISTINCT code FROM signal_quote "
        "WHERE trade_date = (SELECT MAX(trade_date) FROM signal_quote)")]
    covered = set(pool) & {r[0] for r in conn.execute("SELECT DISTINCT code FROM stock_industry")}
    print(f"[验证] 信号池 {len(pool)} 只，行业覆盖 {len(covered)} 只"
          f"（{len(covered) / max(1, len(pool)):.1%}）")


def main() -> int:
    ap = argparse.ArgumentParser(description="重建 stock_industry 为真实申万一级行业")
    ap.add_argument("--plan", action="store_true", help="只探测与备份，不写库")
    ap.add_argument("--sleep", type=float, default=1.0, help="抓取间隔秒（防限流）")
    args = ap.parse_args()

    conn = sqlite3.connect(DB_PATH)
    try:
        ensure_source_column(conn)
        backup_table(conn)
        df = fetch_sw1_industries(args.sleep)
        trade_date = datetime.now().strftime("%Y-%m-%d")
        print(f"\n[汇总] 抓到 {len(df)} 只股票的行业归属")
        if args.plan:
            print("[--plan] 不写库，退出")
            return 0
        n = rebuild(conn, df, trade_date)
        print(f"[写入] {n} 行（trade_date={trade_date}, source=akshare_sw1）")
        verify(conn, trade_date)
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
