# -*- coding: utf-8 -*-
"""监控与对账层 · 命令行入口（qs.py monitor / qs.py monitor-selfcheck）。"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from typing import List

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import monitor_env
import monitor_store as store
from monitor_core import (MonitorError, ReconResult, run_reconciliation)

monitor_env.ensure_paths()


def _print_rec(result: ReconResult) -> None:
    print("量化系统 · 监控与对账层 %s" % monitor_env.MONITOR_VERSION)
    print("-" * 78)
    print("对账编号 : %s%s" % (result.rec_id, "（复用已有记录，未重复落库）" if result.reused else ""))
    print("交易日   : %s" % result.trade_date)
    print("对账指纹 : %s" % result.fingerprint)
    print("差异合计 : %d 条（block %d / warn %d / info %d）"
          % (len(result.diffs), result.block_count(),
             result.warn_count(), result.info_count()))
    print("运行心跳 : %d 层  %s" % (len(result.heartbeats),
                               "全部正常" if result.heartbeat_ok() else "有缺失"))
    print("-" * 78)
    if result.diffs:
        print("差异清单")
        for d in result.diffs:
            print("  [%s] %-18s %s" % (d.severity.upper(), d.diff_type, d.detail))
    else:
        print("差异清单：无，三层口径全部一致。")
    print("-" * 78)
    print("运行心跳")
    for h in result.heartbeats:
        print("  [%s] %-8s %s" % (h.status.upper(), h.layer, h.detail))
    print("-" * 78)


def cmd_monitor(args) -> int:
    """qs.py monitor —— 跑一次对账，或查看历史对账结果（args 为 argparse.Namespace）。"""
    action = str(getattr(args, "action", None) or "run").strip().lower()
    trade_date = getattr(args, "date", None)
    limit = getattr(args, "limit", None)
    want_json = bool(getattr(args, "json", False))
    cfg = monitor_env.load_cfg()
    db_path = monitor_env.resolve_db(cfg, getattr(args, "db", None))

    if action in ("run", "r", ""):
        result = run_reconciliation(trade_date, cfg=cfg, db=db_path)
        if want_json:
            print(json.dumps({
                "rec_id": result.rec_id, "trade_date": result.trade_date,
                "reused": result.reused, "fingerprint": result.fingerprint,
                "diff_count": len(result.diffs),
                "block_count": result.block_count(),
                "warn_count": result.warn_count(),
                "info_count": result.info_count(),
                "heartbeat_ok": result.heartbeat_ok(),
                "diffs": [d.to_dict() for d in result.diffs],
                "heartbeats": [h.to_dict() for h in result.heartbeats],
            }, ensure_ascii=False, indent=2))
            return 0
        _print_rec(result)
        return 0

    conn = store.connect(db_path)
    try:
        store.init_schema(conn)                  # 幂等建表：主库首次 list 也能跑
        if action in ("show", "s"):
            rec = store.latest_rec(conn, trade_date)
            if rec is None:
                print("还没有对账记录。先跑 qs.py monitor --action run。", file=sys.stderr)
                return 2
            result = __import__("monitor_core", fromlist=["load_result"]).load_result(
                conn, str(rec["rec_id"]))
            _print_rec(result)
            return 0
        if action in ("list", "l"):
            recs = store.recent_recs(conn, int(limit or 10))
            if not recs:
                print("还没有对账记录。先跑 qs.py monitor --action run。")
                return 2
            for rec in recs:
                print("%s  %s  差异 %d（block %d / warn %d / info %d）  %s"
                      % (rec["rec_id"], rec["trade_date"], rec["diff_count"],
                         rec["block_count"], rec["warn_count"], rec["info_count"],
                         "心跳OK" if rec["heartbeat_ok"] else "心跳缺失"))
            return 0
        if action in ("heartbeat", "h"):
            rows = store.rec_heartbeats(conn, trade_date=trade_date)
            if not rows:
                print("该交易日没有心跳记录。", file=sys.stderr)
                return 2
            for h in rows:
                print("[%s] %-8s %s" % (str(h["status"]).upper(), h["layer"], h["detail"]))
            return 0
    finally:
        conn.close()
    print("monitor 只支持 --action run / show / list / heartbeat，收到的是：%s" % action)
    return 2


def cmd_monitor_selfcheck(args) -> int:
    """qs.py monitor-selfcheck —— 跑本层自检（同 verify_monitor.py）。"""
    from verify_monitor import main as vm_main
    return vm_main([])


def main() -> int:
    return cmd_monitor(sys.argv[1:])


if __name__ == "__main__":
    sys.exit(main())
