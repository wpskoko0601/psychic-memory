# -*- coding: utf-8 -*-
"""时序哨兵 · 命令行入口。第三批建层，第四批（Q8）加第二层巡检。

两个子命令：
  · `qs.py timing-selfcheck` —— 跑本层自检（同 verify_timing_guard.py）
  · `qs.py timing-sweep`     —— **每日收盘全量巡检**（第二层哨兵）

时序哨兵是**守卫**不是业务命令，没有「关掉断言跑一次」这种入口 ——
留一个跳过 as-of 断言的开关，等于给未来函数开了一道后门。
巡检同理：它只报告 + 留痕，不提供「忽略这次违规」的选项。
"""

from __future__ import annotations

import os
import sqlite3
import sys
from pathlib import Path

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# _HERE 是「目录」而不是「文件」，所以比 config.py 的 parents[3] 少一层：
#   _HERE = .../src/quant/core → parents[0]=quant、[1]=src、[2]=项目根
PROJECT_ROOT = Path(_HERE).resolve().parents[2]
DEFAULT_DB_REL = "data/quant_data.db"


def cmd_timing_selfcheck(args) -> int:
    """qs.py timing-selfcheck —— 跑本层自检（同 verify_timing_guard.py）。"""
    from verify_timing_guard import main as vtg_main
    return vtg_main([])


def _resolve_db(explicit: str | None = None) -> str:
    if explicit:
        return os.path.abspath(str(explicit))
    try:
        from config import load_config, resolve_path
        return str(resolve_path(load_config(), "数据库.路径", DEFAULT_DB_REL))
    except Exception:
        return str(PROJECT_ROOT / DEFAULT_DB_REL)


def run_sweep(conn: sqlite3.Connection, *, quiet: bool = False) -> dict:
    """第二层哨兵：把库里每一份行情快照**逐根**比对一遍。

    判据：某份行情快照的日期，不得晚于它所属信号运行的**决策日**。
    正常情形两者同日（`signal_quote.trade_date == signal_run.trade_date`），
    所以这条判据一旦亮红，说明库里混进了「决策当时还看不到的行情」。

    为什么要有这一层：第一层（决策入口）只看每只票最后一根 K 线，
    对「最后一根 ≤T、中间夹了一根 T+1」的乱序输入会漏；本层逐根看，不漏。
    结论写进 `timing_guard_log(layer='sweep')`。
    """
    import timing_guard as tg

    tg.init_log_schema(conn)
    runs = {str(r["run_id"]): str(r["trade_date"])
            for r in conn.execute("SELECT run_id, trade_date FROM signal_run")}

    # 逐行读、不聚合 —— 巡检的意义就是「逐根」，一聚合就退化回第一层了
    per_run: dict = {}
    for r in conn.execute("SELECT run_id, trade_date FROM signal_quote"):
        per_run.setdefault(str(r["run_id"] or ""), []).append(str(r["trade_date"]))

    checked = 0
    violations = []
    days = set()
    orphan_rows = 0                    # 挂不到任何信号运行的快照行（多为回填的历史日）
    for rid, dates in sorted(per_run.items()):
        decision = runs.get(rid)
        if not decision:
            orphan_rows += len(dates)
            continue
        n, bad = tg.sweep_dates_as_of(
            decision, dates, where="行情快照归属运行 %s" % (rid or "(空)"))
        checked += n
        days.add(decision)
        violations.extend(bad)

    tg.log_check(
        conn, tg.LAYER_SWEEP, "全库行情快照逐根巡检",
        decision_days=len(days), checked_bars=checked, violations=violations,
        detail=("逐根比对 signal_quote 全部行；%d 个决策日、%d 根 K 线"
                % (len(days), checked)
                + ("；另有 %d 行挂不到信号运行（回填的历史日），已跳过" % orphan_rows
                   if orphan_rows else "")))

    result = {"checked_bars": checked, "decision_days": len(days),
              "violations": violations, "orphan_rows": orphan_rows,
              "passed": not violations}
    if not quiet:
        print("时序哨兵 · 第二层（每日收盘全量巡检）")
        print("-" * 68)
        print("逐根比对 : %d 根 K 线、覆盖 %d 个决策日" % (checked, len(days)))
        if orphan_rows:
            print("跳过     : %d 行行情快照挂不到信号运行（多为回填的历史日）" % orphan_rows)
        if violations:
            print("越界     : %d 条 —— 违反 as-of 契约" % len(violations))
            for v in violations[:10]:
                print("   · %s" % v)
        else:
            print("结论     : 全部合规（没有任何一根 K 线晚于它的决策日）")
        print("-" * 68)
        print("结论已留痕：timing_guard_log（layer='sweep'）")
    return result


def cmd_timing_sweep(args) -> int:
    """qs.py timing-sweep —— 每日收盘全量巡检（第二层哨兵）。"""
    db = _resolve_db(getattr(args, "db", None))
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        res = run_sweep(conn, quiet=bool(getattr(args, "json", False)))
    finally:
        conn.close()
    if getattr(args, "json", False):
        import json
        print(json.dumps({k: v for k, v in res.items() if k != "violations"},
                         ensure_ascii=False, indent=2))
    return 0 if res["passed"] else 1
