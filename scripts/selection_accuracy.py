# -*- coding: utf-8 -*-
"""集成荐股（LGB+XGB，daily_selection 表）的**逐日前向成绩**（selection-accuracy-0.1.0，2026-12-12）。

为什么要有它
------------
页面上「集成荐股」每天有名单，但上线后从来没有按天记过成绩，只有训练时的 CV IC。
而主模型 A 有 signal_accuracy.json。两套算法用不同口径、不同样本，谁强谁弱说不清。
本脚本用**和 accuracy_report 完全一样的口径**给集成荐股记账：
  · 名单 = daily_selection 当日 rank 最小的前 10 只（与页面 /api/pick/ensemble 同源）；
  · 买入价 = signal_quote 的 T+1 开盘，卖出价 = T+h 收盘（不复权真实价，与模拟盘一致）；
  · 基准 = 同日全池（signal_row tradable=1 且四因子 + score 非空）等权收益；
  · 手续费：这里记录的是**未扣费的毛超额**（与 accuracy_report 一致，便于同口径对比）。
干净段沿用 2026-10-29（集成名单表从 2026-11-17 才有，之前的日期记不进去）。

只读库表、只写自己的 selection_accuracy 表与 data/selection_accuracy.json，绝不改推荐名单。

用法：
    python scripts/selection_accuracy.py --horizons 5,10 --lookback 120
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sqlite3
import statistics
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import accuracy_report as ar          # noqa: E402 复用同一份行情读取与口径

VERSION = "selection-accuracy-0.1.0"
DEFAULT_DB = os.path.join(ROOT, "data", "quant_data.db")
DEFAULT_JSON = os.path.join(ROOT, "data", "selection_accuracy.json")
CLEAN_START = ar.CLEAN_START
HORIZONS = (5, 10)


def ensure_table(conn: sqlite3.Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS selection_accuracy (
            trade_date   TEXT NOT NULL,
            horizon      INTEGER NOT NULL,
            n_candidates INTEGER,
            top_return   REAL,
            pool_return  REAL,
            excess       REAL,
            hit_rate     REAL,
            note         TEXT,
            created_at   TEXT,
            PRIMARY KEY (trade_date, horizon)
        )
    """)


def evaluate(conn: sqlite3.Connection, horizons=(5, 10), lookback: int = 120) -> list[dict]:
    """逐日结算集成荐股名单；返回每天的记录（未到期的不写）。"""
    ensure_table(conn)
    days = [r[0] for r in conn.execute(
        "SELECT DISTINCT trade_date FROM daily_selection WHERE trade_date >= ? "
        "ORDER BY trade_date", (CLEAN_START,))]
    days = days[-lookback:]
    if not days:
        return []
    qdays = [r[0] for r in conn.execute(
        "SELECT DISTINCT trade_date FROM signal_quote WHERE trade_date >= ? ORDER BY trade_date",
        (days[0],))]
    quotes = {}
    for d, code, o, c in conn.execute(
            "SELECT trade_date, code, open, close FROM signal_quote WHERE trade_date >= ?",
            (days[0],)):
        quotes.setdefault(d, {})[code] = (o, c)
    out = []
    now = dt.datetime.now().isoformat(timespec="seconds")
    for day in days:
        picks = conn.execute(
            "SELECT code, name FROM daily_selection WHERE trade_date=? AND rank<=10 ORDER BY rank",
            (day,)).fetchall()
        if not picks:
            continue
        # 基准池与 accuracy_report 同一口径（同池等权），避免「换池子比收益」的假象
        rows = conn.execute(
            "SELECT code, momentum_20, ma_position_20, volatility_20, amount_ratio_5_20, "
            "score, tradable FROM signal_row WHERE trade_date=? AND tradable=1", (day,)).fetchall()
        pool_codes = [r[0] for r in rows
                      if all(r[i] is not None for i in range(1, 6))]
        for h in horizons:
            future = [d for d in qdays if d > day][:h]
            if len(future) < h:
                continue
            entry_day, exit_day = future[0], future[-1]
            top_rets, notes = [], []
            for code, _name in picks:
                e = (quotes.get(entry_day) or {}).get(code)
                x = (quotes.get(exit_day) or {}).get(code)
                if not e or not x or not e[0] or not x[1] or e[0] <= 0 or x[1] <= 0:
                    notes.append("%s 行情缺失" % code)
                    continue
                top_rets.append(float(x[1]) / float(e[0]) - 1.0)
            pool_rets = []
            for code in pool_codes:
                e = (quotes.get(entry_day) or {}).get(code)
                x = (quotes.get(exit_day) or {}).get(code)
                if e and x and e[0] and x[1] and e[0] > 0 and x[1] > 0:
                    pool_rets.append(float(x[1]) / float(e[0]) - 1.0)
            if len(top_rets) < 5 or len(pool_rets) < 5:
                continue
            top_mean = statistics.mean(top_rets)
            pool_mean = statistics.mean(pool_rets)
            rec = {
                "trade_date": day, "horizon": h, "n_candidates": len(top_rets),
                "top_return": top_mean, "pool_return": pool_mean,
                "excess": top_mean - pool_mean,
                "hit_rate": sum(1 for v in top_rets if v > pool_mean) / len(top_rets),
                "note": ("；".join(notes) + ("；" if notes else "") +
                         "毛超额（未扣费），与 accuracy_report 同口径；名单=daily_selection 前10"),
                "created_at": now,
            }
            conn.execute(
                "INSERT OR REPLACE INTO selection_accuracy (trade_date,horizon,n_candidates,"
                "top_return,pool_return,excess,hit_rate,note,created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (rec["trade_date"], h, rec["n_candidates"], rec["top_return"],
                 rec["pool_return"], rec["excess"], rec["hit_rate"], rec["note"], now))
            out.append(rec)
    conn.commit()
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="集成荐股逐日前向成绩")
    ap.add_argument("--db", default=DEFAULT_DB)
    ap.add_argument("--horizons", default="5,10")
    ap.add_argument("--lookback", type=int, default=120)
    ap.add_argument("--json", default=DEFAULT_JSON)
    a = ap.parse_args(argv)
    horizons = tuple(int(x) for x in a.horizons.split(","))
    conn = sqlite3.connect(a.db)
    conn.row_factory = sqlite3.Row
    recs = evaluate(conn, horizons, a.lookback)
    summary = {}
    for h in horizons:
        rs = [r for r in recs if r["horizon"] == h]
        if rs:
            summary[str(h)] = {
                "n_days": len(rs),
                "avg_excess": sum(r["excess"] for r in rs) / len(rs),
                "positive_days": sum(1 for r in rs if r["excess"] > 0),
                "avg_hit_rate": sum(r["hit_rate"] for r in rs) / len(rs),
                "latest": rs[-1]["trade_date"],
            }
    payload = {"version": VERSION, "updated": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
               "clean_start": CLEAN_START, "summary": summary, "records": recs}
    with open(a.json, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    print(json.dumps({"settled": len(recs), "summary": summary}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
