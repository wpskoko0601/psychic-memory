# -*- coding: utf-8 -*-
"""审计账本层 · 命令行入口（qs.py audit / qs.py audit-selfcheck）。"""

from __future__ import annotations

import json
import os
import sys
from typing import List, Optional

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import audit_env
import audit_store as store
import audit_replay as replay_mod

audit_env.ensure_paths()

EXIT_OK = 0
EXIT_CHECK_FAILED = 1
EXIT_NOT_READY = 2


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def _pick_run(conn, run_id: Optional[str]) -> Optional[str]:
    """没给 run_id 就取最近一次模拟运行（按 created_at 倒序）。"""
    if run_id:
        return str(run_id)
    try:
        row = conn.execute(
            "SELECT run_id FROM simulation_run ORDER BY created_at DESC, run_id DESC "
            "LIMIT 1").fetchone()
    except Exception:
        return None
    return str(row["run_id"]) if row else None


def _verify_and_record(conn, run_id: str) -> dict:
    """跑六项自检、落库结论、异常时写监控层，返回汇总。"""
    checks = replay_mod.run_verification(conn, run_id)
    verdict = replay_mod.summarize(checks)
    res = None
    try:
        res = replay_mod.replay(conn, run_id)
        replayed_cash = round(float(res.cash), 2)
    except replay_mod.AuditReplayError:
        replayed_cash = 0.0
    sim_row = conn.execute("SELECT end_cash FROM simulation_run WHERE run_id = ?",
                           (str(run_id),)).fetchone()
    detail = ("账实一致：六项全过（现金与逐只持仓都能从账本重建）"
              if verdict["passed"]
              else "账实不一致，未通过：" + "、".join(verdict["failed_names"]))
    store.record_verify(conn, {
        "run_id": str(run_id),
        "verified_at": store.now_iso_utc(),
        "audit_version": audit_env.AUDIT_VERSION,
        "event_count": store.count_events(conn, run_id),
        "passed": 1 if verdict["passed"] else 0,
        "fail_count": verdict["fail_count"],
        "replayed_cash": replayed_cash,
        "end_cash": float(sim_row["end_cash"]) if sim_row else 0.0,
        "checks_json": json.dumps(
            [{"name": n, "passed": bool(ok), "detail": d} for n, ok, d in checks],
            ensure_ascii=False),
        "detail": detail,
    })
    if not verdict["passed"]:
        _mark_monitor(conn, run_id, detail, verdict)
    return {"run_id": str(run_id), "checks": checks, "verdict": verdict,
            "replayed_cash": replayed_cash, "detail": detail}


def _mark_monitor(conn, run_id: str, detail: str, verdict: dict) -> None:
    """把异常 run 写进监控层。

    落点说明（为什么写 monitor_heartbeat 的 audit 层）：
      monitor_heartbeat 的主键是 (layer, trade_date)，layer 本身没有取值约束，
      所以加一层 `audit` 不需要改任何既有表结构（红线：既有表结构只读不改）。
      ⚠️ status 的三档 ok/missing/skip 里没有「异常」这一档，这里用 `missing`
      表示「该日审计未通过 / 没有通过记录」。这是**将就现有枚举**，已写进交付
      文档《疑问清单》——真要一个语义准确的档位，就得动既有表的 CHECK 约束。
    """
    trade_date = _run_end_date(conn, run_id)
    if not trade_date:
        return
    try:
        import monitor_store as mstore
    except Exception:
        return
    try:
        mstore.init_schema(conn)
        conn.execute(
            "INSERT INTO monitor_heartbeat (layer, trade_date, status, "
            "last_record_id, detail) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(layer, trade_date) DO UPDATE SET "
            "status=excluded.status, last_record_id=excluded.last_record_id, "
            "detail=excluded.detail",
            ("audit", trade_date, "missing", str(run_id), detail))
        conn.commit()
    except Exception:
        # 监控层写不进去不该把审计校验本身搞挂：校验结论已经落 audit_verify 了。
        pass


def _run_end_date(conn, run_id: str) -> Optional[str]:
    row = conn.execute("SELECT end_date FROM simulation_run WHERE run_id = ?",
                       (str(run_id),)).fetchone()
    return str(row["end_date"]) if row else None


def _print_verify(conn, pack: dict) -> None:
    print("量化系统 · 审计账本 %s" % audit_env.AUDIT_VERSION)
    print("-" * 78)
    print("模拟运行 : %s" % pack["run_id"])
    print("账本条数 : %d 条事件" % store.count_events(conn, pack["run_id"]))
    print("重放现金 : %.2f 元" % pack["replayed_cash"])
    print("-" * 78)
    for line in replay_mod.format_checks(pack["checks"]):
        print(line)
    print("-" * 78)
    v = pack["verdict"]
    if v["passed"]:
        print("结论：账实一致（%d/%d 项通过）" % (v["pass_count"], v["total"]))
    else:
        print("结论：账实不一致 —— 未通过 %d 项：%s"
              % (v["fail_count"], "、".join(v["failed_names"])))
        print("      该 run 已标记异常并写入 monitor_heartbeat（layer=audit）。")
    print("-" * 78)


# ---------------------------------------------------------------------------
# 子命令
# ---------------------------------------------------------------------------
def cmd_audit(args) -> int:
    """qs.py audit —— 校验 / 查看 / 重放审计账本。"""
    action = str(getattr(args, "action", None) or "verify").strip().lower()
    want_json = bool(getattr(args, "json", False))
    limit = int(getattr(args, "limit", None) or 10)
    cfg = audit_env.load_cfg()
    db_path = audit_env.resolve_db(cfg, getattr(args, "db", None))

    conn = store.connect(db_path)
    try:
        store.init_schema(conn)

        if action in ("list", "l"):
            rows = store.recent_verifies(conn, limit)
            if not rows:
                print("还没有任何审计校验结论。先跑 qs.py audit --action verify。")
                return EXIT_NOT_READY
            for r in rows:
                print("%s  %s  事件 %4d  六项 %s  %s"
                      % (r["run_id"], r["verified_at"], r["event_count"],
                         "全过" if r["passed"] else "未过(%d项)" % r["fail_count"],
                         r["detail"] or ""))
            return EXIT_OK

        if action in ("events", "e"):
            run_id = _pick_run(conn, getattr(args, "run_id", None))
            if not run_id:
                print("找不到可用的模拟运行。先跑 python qs.py simulation。",
                      file=sys.stderr)
                return EXIT_NOT_READY
            rows = store.read_events(conn, run_id)
            if not rows:
                print("run_id=%s 在审计账本里没有任何事件。" % run_id,
                      file=sys.stderr)
                return EXIT_NOT_READY
            if want_json:
                print(json.dumps([{**r, "payload": json.loads(r["payload"])}
                                  for r in rows], ensure_ascii=False, indent=2))
                return EXIT_OK
            print("量化系统 · 审计账本 %s  run=%s  共 %d 条"
                  % (audit_env.AUDIT_VERSION, run_id, len(rows)))
            print("-" * 78)
            shown = 0
            for r in rows:
                if limit and shown >= limit and limit > 0:
                    print("...（其余 %d 条省略，用 --limit 调整）" % (len(rows) - shown))
                    break
                print("#%-6d %s  %-14s %s" % (
                    r["seq"], r["ts"], r["event_type"],
                    json.dumps(json.loads(r["payload"]), ensure_ascii=False)[:150]))
                shown += 1
            return EXIT_OK

        if action in ("replay", "r"):
            run_id = _pick_run(conn, getattr(args, "run_id", None))
            if not run_id:
                print("找不到可用的模拟运行。先跑 python qs.py simulation。",
                      file=sys.stderr)
                return EXIT_NOT_READY
            try:
                res = replay_mod.replay(conn, run_id)
            except replay_mod.AuditReplayError as exc:
                print("重放失败：%s" % exc, file=sys.stderr)
                return EXIT_CHECK_FAILED
            if want_json:
                print(json.dumps({
                    "run_id": run_id, "initial_cash": res.initial_cash,
                    "cash": round(res.cash, 2), "positions": res.open_positions(),
                    "orders": len(res.submits), "fills": len(res.fills),
                    "rejects": len(res.rejects), "events": res.event_count,
                }, ensure_ascii=False, indent=2))
                return EXIT_OK
            print("量化系统 · 审计账本 %s（只重放，不落库）" % audit_env.AUDIT_VERSION)
            print("-" * 78)
            print("模拟运行 : %s" % run_id)
            print("初始现金 : %.2f 元" % res.initial_cash)
            print("重放现金 : %.2f 元" % res.cash)
            print("重放持仓 : %s" % replay_mod._fmt_pos(res.open_positions()))
            print("订单/成交/拒单：%d / %d / %d（事件 %d 条）"
                  % (len(res.submits), len(res.fills), len(res.rejects),
                     res.event_count))
            print("-" * 78)
            return EXIT_OK

        if action in ("illegal", "i"):
            # 非法状态迁移的审计痕（第二批订单状态机留下的 RISK_ACTION）。
            rows = store.find_illegal_transitions(conn)
            if want_json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
                return EXIT_OK
            if not rows:
                print("账本里没有任何非法状态迁移痕（ILLEGAL_TRANSITION）。")
                return EXIT_OK
            print("量化系统 · 审计账本 %s —— 非法状态迁移痕 %d 条"
                  % (audit_env.AUDIT_VERSION, len(rows)))
            print("-" * 78)
            for r in rows:
                p = r["payload"]
                print("#%-6d %s  %s" % (r["seq"], r["ts"], p.get("order_key")))
                print("         %s → %s   %s"
                      % (p.get("from") or "（不存在）", p.get("to"), p.get("why") or ""))
                if p.get("reason"):
                    print("         事由：%s" % p["reason"])
            print("-" * 78)
            return EXIT_OK

        if action in ("show", "s"):
            run_id = getattr(args, "run_id", None)
            row = store.latest_verify(conn, run_id)
            if row is None:
                print("还没有审计校验结论。先跑 qs.py audit --action verify。",
                      file=sys.stderr)
                return EXIT_NOT_READY
            checks = json.loads(row["checks_json"])
            if want_json:
                print(json.dumps({
                    "run_id": row["run_id"], "verified_at": row["verified_at"],
                    "passed": bool(row["passed"]), "fail_count": row["fail_count"],
                    "replayed_cash": row["replayed_cash"],
                    "end_cash": row["end_cash"], "detail": row["detail"],
                    "checks": checks,
                }, ensure_ascii=False, indent=2))
                return EXIT_OK
            print("量化系统 · 审计账本 %s" % audit_env.AUDIT_VERSION)
            print("-" * 78)
            print("模拟运行 : %s" % row["run_id"])
            print("校验时刻 : %s" % row["verified_at"])
            print("-" * 78)
            for c in checks:
                print("  [%s] %s" % ("PASS" if c["passed"] else "FAIL", c["name"]))
                print("         %s" % c["detail"])
            print("-" * 78)
            print("结论：%s" % (row["detail"] or ""))
            print("-" * 78)
            return EXIT_OK if row["passed"] else EXIT_CHECK_FAILED

        if action in ("verify", "run", "v", ""):
            run_id = _pick_run(conn, getattr(args, "run_id", None))
            if not run_id:
                print("找不到可用的模拟运行。先跑 python qs.py simulation。",
                      file=sys.stderr)
                return EXIT_NOT_READY
            if not store.has_run(conn, run_id):
                print("run_id=%s 在审计账本里没有任何事件；无法校验。\n"
                      "修复：重跑一次 python qs.py simulation（模拟结束会自动记账），"
                      "或确认这个 run 是不是在审计账本上线之前产生的。"
                      % run_id, file=sys.stderr)
                return EXIT_NOT_READY
            pack = _verify_and_record(conn, run_id)
            if want_json:
                print(json.dumps({
                    "run_id": pack["run_id"],
                    "passed": pack["verdict"]["passed"],
                    "fail_count": pack["verdict"]["fail_count"],
                    "replayed_cash": pack["replayed_cash"],
                    "checks": [{"name": n, "passed": bool(ok), "detail": d}
                               for n, ok, d in pack["checks"]],
                }, ensure_ascii=False, indent=2))
            else:
                _print_verify(conn, pack)
            return EXIT_OK if pack["verdict"]["passed"] else EXIT_CHECK_FAILED
    finally:
        conn.close()

    print("audit 只支持 --action verify / replay / show / list / events / illegal，"
          "收到的是：%s" % action)
    return EXIT_NOT_READY


def cmd_audit_selfcheck(args) -> int:
    """qs.py audit-selfcheck —— 跑本层自检（同 verify_audit.py）。"""
    from verify_audit import main as va_main
    return va_main([])
