# -*- coding: utf-8 -*-
"""把本地行情缓存回填进 signal_quote（补齐「这张表还不存在时」的历史快照）。

背景
----
signal_quote 是随「T 日收盘出信号 → T+1 开盘成交」这条口径一起加的。
在此之前跑过的信号运行并没有落这张表，于是历史日期的**开盘价缺失**，
模拟层就没法按 T+1 开盘价成交。

本脚本读 `data/cache/signals/quotes_<YYYYMMDD>.json`（信号层取数时留下的
完整 K 线缓存，**含 open**），把「每个缓存日期的当日那一根」按全池写进
signal_quote。这些缓存本来是信号层的取数留档，不是新造数据。

用法
----
    python src/quant/signals/backfill_quotes.py              # 回填全部可回填日期
    python src/quant/signals/backfill_quotes.py --dry-run     # 只报会写什么，不落库
    python src/quant/signals/backfill_quotes.py --cache-dir <你的缓存目录>

幂等
----
同一天重复跑只是把同样内容再覆盖一遍（ON CONFLICT DO UPDATE），不会产生重复行，
也不会动 signal_row / signal_run 等既有表（本脚本只写 signal_quote）。
"""

from __future__ import annotations

import argparse
import glob
import os
import sqlite3
import sys

import signal_env                        # noqa: F401  import 即挂好 sys.path
import signal_store as store
import quote_source as qs


def _run_id_of(conn: sqlite3.Connection, day: str) -> str:
    """找该交易日最近一次信号运行的 run_id；没有就返回空串（不是错误）。"""
    try:
        row = conn.execute(
            "SELECT run_id FROM signal_run WHERE trade_date = ? "
            "ORDER BY created_at DESC LIMIT 1", (str(day),)).fetchone()
    except sqlite3.Error:
        return ""
    return str(row["run_id"]) if row is not None else ""


def _day_of(base: str) -> str:
    """quotes_20261008.json → 2026-10-08；不合规返回空串。"""
    stem = os.path.basename(base)
    if not (stem.startswith("quotes_") and stem.endswith(".json")):
        return ""
    stamp = stem[len("quotes_"):-len(".json")]
    if len(stamp) != 8 or not stamp.isdigit():
        return ""
    return "%s-%s-%s" % (stamp[:4], stamp[4:6], stamp[6:])


def backfill(db_path: str | None = None, cache_dir: str | None = None, *,
             dry_run: bool = False, quiet: bool = False) -> dict:
    """执行回填。返回 {done, skipped, total_rows, db, cache, dry_run}。"""
    cfg = signal_env.load_cfg()
    db = signal_env.resolve_db(cfg, db_path)
    cache = signal_env.resolve_cache(cfg, cache_dir)

    conn = store.connect(db)
    try:
        if not dry_run:
            store.init_schema(conn)      # 幂等：确保 signal_quote 存在
        files = sorted(glob.glob(os.path.join(cache, "quotes_*.json")))
        done, skipped, total_rows = [], [], 0
        for path in files:
            day = _day_of(path)
            if not day:
                skipped.append((os.path.basename(path), "文件名不是 quotes_YYYYMMDD.json"))
                continue
            qset = qs.load_cache(cache, day)
            if qset is None or not getattr(qset, "bars", None):
                skipped.append((os.path.basename(path), "缓存读不出来或没有 K 线"))
                continue
            rid = _run_id_of(conn, day)
            if dry_run:
                n = sum(1 for bars in qset.bars.values()
                        for b in bars if str(b.date) == day)
            else:
                n = store.save_quotes(conn, day, qset, run_id=rid,
                                      source=qs.SOURCE_CACHE)
            total_rows += n
            done.append((day, n, rid))
    finally:
        conn.close()

    if not quiet:
        print("库文件：%s" % db)
        print("缓存目录：%s" % cache)
        print("找到缓存文件 %d 个%s" % (len(files), "（dry-run，不落库）" if dry_run else ""))
        print("-" * 68)
        for day, n, rid in done:
            print("  %s  写入 %3d 行   来源运行：%s" % (day, n, rid or "（当日无信号运行）"))
        for name, why in skipped:
            print("  跳过 %s：%s" % (name, why))
        print("-" * 68)
        print("合计 %d 个日期、%d 行" % (len(done), total_rows))
    return {"done": done, "skipped": skipped, "total_rows": total_rows,
            "db": db, "cache": cache, "dry_run": dry_run}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="把本地行情缓存回填进 signal_quote")
    ap.add_argument("--db", default=None, help="数据库路径（默认取配置）")
    ap.add_argument("--cache-dir", default=None, help="行情缓存目录（默认取配置）")
    ap.add_argument("--dry-run", action="store_true", help="只报告，不写库")
    args = ap.parse_args(argv)
    backfill(args.db, args.cache_dir, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
