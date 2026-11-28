#!/usr/bin/env python3
"""断言：决策位（is_decision=1）只由「有结论的 run」占用（2026-11-04 修）

【起因】开机守卫任务（/SC ONSTART）在 06:52 盘前跑了一次引擎：当天还没开盘 ⇒
  278 行 close 全空、tradable 全 0（untradable_code=NO_DATA），但因子分沿用上一交易日、
  trade_date 被标成当天，还因为 is_realtime=1 而抢到 is_decision=1
  ⇒ 「今日出票 10 只」实际 0 只可交易；且当天 15:35 的正常跑反而拿不到决策位。

【本探针断言三件事】（在内存库上跑，**不碰真库**）
  ① 空壳 run（tradable 全 0）⇒ is_decision 必须为 0
  ② 有结论 run（tradable=1）⇒ is_decision 必须为 1
  ③ 空壳先跑、有结论后跑 ⇒ 有结论那份仍能拿到决策位（空壳不占位）
  ④ 占着决策位的 prior 若自身无可交易行 ⇒ 不算占位（存量空壳不挡今天的正常跑）

用法：python3 scripts/probe_decision_slot.py
"""
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 与项目既有入口同写法（qs.py 放 src；signal_cli.py 放 src/quant/signals —— factor_lib 是顶层模块）
for _p in (os.path.join(ROOT, "src", "quant", "signals"), os.path.join(ROOT, "src"), ROOT):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import signal_store as store  # noqa: E402

FAILS = []


def ok(cond, msg):
    print(("  PASS  " if cond else "  FAIL  ") + msg)
    if not cond:
        FAILS.append(msg)


def make_mem_db():
    """按真库表结构在内存里搭一套（不碰真库一行）。"""
    src = sqlite3.connect(os.path.join(ROOT, "data", "quant_data.db"))
    mem = sqlite3.connect(":memory:")
    mem.row_factory = sqlite3.Row
    for (name,) in src.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
        "('signal_run','signal_row','signal_factor_value')"
    ).fetchall():
        sql = src.execute("SELECT sql FROM sqlite_master WHERE name=?", (name,)).fetchone()[0]
        mem.execute(sql)
    src.close()
    return mem


def meta_of(trade_date, run_id):
    return {
        "run_id": run_id,
        "trade_date": trade_date,
        "created_at": trade_date + "T06:52:24+08:00",
        "signal_version": "signal-0.1.0",
        "data_snapshot_id": None,
        "data_version_tag": "dv-probe",
        "data_source": "sina:http-daily",
        "is_realtime": 1,
        "universe_size": 2,
        "row_count": 2,
        "fingerprint": "fp-" + run_id,
        "config_fingerprint": "cfp-probe",
        "as_of_policy": "close-of-trade-date",
        "universe_filter": "registry:authority",
        "universe_filter_json": "{}",
        "note": "probe",
        "backfill": 0,
        "snapshot_version": None,
    }


def rows_of(run_id, trade_date, tradable):
    out = []
    for i, code in enumerate(("300661", "002594")):
        out.append({
            "run_id": run_id, "trade_date": trade_date, "code": code, "name": "probe" + code,
            "close": 75.0 if tradable else None, "pct_chg": 1.0 if tradable else None,
            "momentum_20": 0.1, "ma_position_20": 0.5, "amount_ratio_5_20": 1.0,
            "volatility_20": 0.2, "factors_json": "{}",
            "score": 2.0 - i * 0.1, "rank": i + 1,
            "signal_type": "LONG_CANDIDATE" if tradable else "EXCLUDED",
            "tradable": 1 if tradable else 0,
            "untradable_code": None if tradable else "NO_DATA",
            "untradable_reason": None if tradable else "数据缺失：当天没有该标的的行情记录，不下结论",
            "reason": "probe",
            "signal_version": "signal-0.1.0",
            "data_version_tag": "dv-probe",
            "created_at": trade_date + "T06:52:24+08:00",
        })
    return out


def decision_of(conn, trade_date):
    row = conn.execute(
        "SELECT is_decision FROM signal_run WHERE trade_date = ? ORDER BY created_at DESC LIMIT 1",
        (trade_date,)).fetchone()
    return None if row is None else int(row["is_decision"])


def main():
    print("═══ 断言：决策位只由「有结论的 run」占用 ═══\n")

    # ① 空壳 run ⇒ is_decision 必须 0
    conn = make_mem_db()
    rid, reused = store.save_run(conn, meta_of("2026-11-04", "sg-probe-shell"),
                                 rows_of("sg-probe-shell", "2026-11-04", False), [])
    ok(not reused, "①a 空壳 run 首次写入（不是复用已有记录）")
    ok(decision_of(conn, "2026-11-04") == 0,
       "①b 空壳 run（tradable 全 0）的 is_decision = 0（不得占决策位）")

    # ② 有结论 run ⇒ is_decision 必须 1
    conn2 = make_mem_db()
    rid2, _ = store.save_run(conn2, meta_of("2026-11-04", "sg-probe-real"),
                              rows_of("sg-probe-real", "2026-11-04", True), [])
    ok(decision_of(conn2, "2026-11-04") == 1,
       "②  有结论 run（tradable=1）的 is_decision = 1")

    # ③ 空壳先跑、有结论后跑 ⇒ 后者仍拿到决策位
    conn3 = make_mem_db()
    store.save_run(conn3, meta_of("2026-11-04", "sg-probe-shell2"),
                   rows_of("sg-probe-shell2", "2026-11-04", False), [])
    store.save_run(conn3, meta_of("2026-11-04", "sg-probe-real2"),
                   rows_of("sg-probe-real2", "2026-11-04", True), [])
    got = conn3.execute(
        "SELECT run_id, is_decision FROM signal_run WHERE trade_date='2026-11-04' "
        "ORDER BY created_at DESC").fetchall()
    ok(any(r["run_id"] == "sg-probe-real2" and int(r["is_decision"]) == 1 for r in got),
       "③  空壳先跑、有结论后跑 ⇒ 有结论那份拿到决策位（空壳不挡位）")

    # ④ 占着决策位的 prior 若自身无可交易行 ⇒ 不算占位
    conn4 = make_mem_db()
    # 手工造一份「历史空壳但已标 is_decision=1」的存量行（模拟今天 06:52 那条）
    m = meta_of("2026-11-04", "sg-probe-legacy-shell")
    m["fingerprint"] = "fp-legacy"
    store.save_run(conn4, m, rows_of("sg-probe-legacy-shell", "2026-11-04", False), [])
    conn4.execute("UPDATE signal_run SET is_decision = 1 WHERE run_id = 'sg-probe-legacy-shell'")
    store.save_run(conn4, meta_of("2026-11-04", "sg-probe-after-legacy"),
                   rows_of("sg-probe-after-legacy", "2026-11-04", True), [])
    ok(decision_of(conn4, "2026-11-04") == 1,
       "④  存量空壳占着 is_decision=1 时，新跑的有结论 run 仍能拿到决策位")

    print("\n结果：" + ("PASS" if not FAILS else "FAIL（%d 项）" % len(FAILS)))
    for f in FAILS:
        print("  ✗ " + f)
    return 1 if FAILS else 0


if __name__ == "__main__":
    raise SystemExit(main())
