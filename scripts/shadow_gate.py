# -*- coding: utf-8 -*-
"""9 条切换门槛自动评估（shadow-gate-0.1.0，2026-11-05）。

阈值来源：reports/pool-switch-feasibility-20261105.md §3.3（由实测反推，不为了
让今天过而放宽）。每天读完影子 run 自动判定，输出逐条通过/不通过与连续通过天数。

用法：
    python scripts/shadow_gate.py                     # 今天
    python scripts/shadow_gate.py --date 2026-11-05 --json-out data/shadow/gate/20261105.json

退出码：0 评估完成 / 1 当日没有影子 run（无法评估）。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "src"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "signals"))
sys.path.insert(0, os.path.join(ROOT, "src", "quant", "data"))

import signal_env                                   # noqa: E402
signal_env.ensure_paths()
import signal_store as store                        # noqa: E402
import signal_health                                # noqa: E402
import shadow_pool as sp                            # noqa: E402

VERSION = "shadow-gate-0.2.0"

GATES = [
    ("coverage", "行情覆盖率", ">=98%"),
    ("quote_fresh", "当日 K 线新鲜度", ">=98%"),
    ("fail_rate", "单日取数失败率", "<1%"),
    ("quote_minutes", "行情单次耗时", "<30 min"),
    ("total_minutes", "行情+复权总耗时", "<120 min"),
    ("adj_coverage", "复权覆盖率", ">=99%"),
    ("adj_fresh", "复权新鲜度", ">=95%"),
    ("pool_intent", "pool_intent_count 稳定", "4250~4400 且日缩水<10%"),
    ("health_5d", "健康闸连续 5 天绿", ">=5 天"),
]


def _health_days(conn, day: str, limit: int = 10):
    """从 trade_calendar 取截至 day 的最近 N 个交易日，逐日跑 signal_health。"""
    try:
        days = [r[0] for r in conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
            "AND cal_date<=? ORDER BY cal_date DESC LIMIT ?", (day, limit))]
    except Exception:                            # noqa: BLE001
        days = []
    out = []
    for d in sorted(days):
        try:
            res = signal_health.evaluate(conn, d)
            out.append({"date": d, "ok": bool(res.get("ok")),
                        "runId": res.get("runId"),
                        "poolIntentCount": res.get("poolIntentCount"),
                        "reasons": (res.get("reasons") or [])[:3]})
        except Exception as exc:                 # noqa: BLE001
            out.append({"date": d, "ok": False,
                        "reasons": ["signal_health 起不来：%s" % type(exc).__name__]})
    return out


def _streak(rows, ok_key="ok"):
    n = 0
    for r in reversed(rows):
        if r.get(ok_key):
            n += 1
        else:
            break
    return n


def _prev_intent(conn, day: str):
    """day 之前最近一个影子 run 的 pool_intent_count（没有则 None）。"""
    row = conn.execute(
        "SELECT pool_intent_count FROM shadow_run WHERE trade_date < ? "
        "ORDER BY trade_date DESC, created_at DESC LIMIT 1", (day,)).fetchone()
    try:
        return int(row[0]) if row and row[0] else None
    except (TypeError, ValueError, IndexError):
        return None


def _streak_days(conn, day: str):
    """连续天数的日历基准：day 本身 + 之前逐个**交易日**（查表，不推算自然日）。

    【2026-11-13】预注册（reports/pool-switch-feasibility-20261105.md §3.3）写的是
    「连续 **5 个交易日**影子跑」。此前这里遍历的是 `SELECT DISTINCT trade_date
    FROM shadow_run` —— 只含**跑过**的日子，中间漏跑的交易日被静默跳过，于是隔着
    几周也能凑出「连续 5 天」，switchReady 提前触发。改成按日历逐个交易日走，
    漏跑一天就断，口径与预注册文本一致。

    日历取不到（缺表/缺行）时只返回 [day]：连续性无从证明就不声称，宁可比旧行为
    更严，也不回落到「跳过缺口」那套。与红线「日历缺行时停跑、不猜节假日」同向。
    """
    try:
        prev = [r[0] for r in conn.execute(
            "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
            "AND cal_date<? ORDER BY cal_date DESC", (day,))]
    except sqlite3.Error:
        prev = []
    return [day] + prev


def _gate_checks(run, prev_intent) -> dict:
    """GATES 前 8 条的**唯一**判定式：当日与历史日共用同一份。

    【2026-11-13】此前历史日那套是另写的一段内联表达式，漏了 pool_intent 的
    「日缩水<10%」——而 GATES 里声明的规则明明白白写着「4250~4400 且日缩水<10%」。
    同一条预注册规则两处实现不一致，历史日会被判得比当日松，连续全过天数被高估，
    switchReady 可能提前触发。这里收拢成一份，口径不再漂移。
    """
    intent = int(run["pool_intent_count"] or 0)
    codes_ok = float(run["codes_ok"] or 0)
    elapsed = float(run["elapsed_s"] or 0)
    adj_elapsed = float(run["adj_elapsed_s"] or 0)
    shrink = ((prev_intent - intent) / float(prev_intent)
              if prev_intent else None)
    return {
        "coverage": (codes_ok / intent >= 0.98) if intent else False,
        "quote_fresh": float(run["quote_fresh_ratio"] or 0) >= 0.98,
        "fail_rate": ((intent - codes_ok) / intent < 0.01) if intent else False,
        "quote_minutes": elapsed < 30 * 60,
        "total_minutes": (elapsed + adj_elapsed) < 120 * 60,
        "adj_coverage": float(run["adj_cov_ratio"] or 0) >= 0.99,
        "adj_fresh": float(run["adj_fresh_ratio"] or 0) >= 0.95,
        "pool_intent": (4250 <= intent <= 4400) and (shrink is None or shrink < 0.10),
    }


def evaluate(conn, day: str) -> dict:
    run = sp.latest_shadow(conn, day)
    if run is None:
        return {"version": VERSION, "tradeDate": day, "ok": False,
                "error": "当日没有影子 run（先跑 scripts/shadow_pool_run.py）"}

    intent = int(run["pool_intent_count"] or 0)
    prev = conn.execute(
        "SELECT trade_date, pool_intent_count FROM shadow_run WHERE trade_date < ? "
        "ORDER BY trade_date DESC, created_at DESC LIMIT 1", (day,)).fetchone()
    prev_intent = int(prev[1]) if prev and prev[1] else None
    shrink = ((prev_intent - intent) / float(prev_intent)
              if prev_intent else None)

    checks = _gate_checks(run, prev_intent)

    health = _health_days(conn, day)
    health_streak = _streak(health)
    checks["health_5d"] = health_streak >= 5

    # 连续「1~8 条全过」的**交易日**：按日历逐个走，漏跑一天即断（见 _streak_days）
    pass_streak = 0
    for d in _streak_days(conn, day):
        r = run if d == day else sp.latest_shadow(conn, d)
        if r is None:
            break
        # 当日与历史日走**同一份**判定式（含 pool_intent 的日缩水<10%）
        day_checks = checks if d == day else _gate_checks(r, _prev_intent(conn, d))
        if not all(day_checks[k] for k, _, _ in GATES[:8]):
            break
        pass_streak += 1

    all_pass_streak = min(pass_streak, health_streak)
    need_more = max(0, 5 - all_pass_streak)

    # pool_intent 不达标时，把影子 run 自己记的**取数侧**证据摆出来。
    # 不摆的话值班只看到「pool_intent_count 稳定 不通过」，无从判断该查取数还是查市场。
    # 实测 11-10→11-11 是 4346→4200（−146），11-12 又回到 4347：单日掉、次日回，
    # 更像快照分页截断而非市场变化。但那次 run 由旧代码落的库，没记取数账本，
    # 所以这里**不替它认定**截断 —— 只有 run 自己标了 incomplete_spot 才这么归因。
    intent_cause = None
    if not checks["pool_intent"]:
        st = str(run["status"] or "")
        nt = str(run["note"] or "")
        intent_cause = ("fetch_truncated"
                        if st == "incomplete_spot" or "快照取数不完整" in nt
                        else "market_or_rules")

    items = []
    for key, label, rule in GATES:
        items.append({"key": key, "label": label, "rule": rule,
                      "pass": bool(checks[key])})
    failed = [i for i in items if not i["pass"]]
    summary = ("今天满足 %d/9 条；未过：%s；连续全过 %d 天，还需 %d 天"
               % (9 - len(failed), "、".join(i["label"] for i in failed) or "无",
                  all_pass_streak, need_more))
    if intent_cause == "fetch_truncated":
        summary += "；pool_intent 不达标先查取数截断（影子 run 已标记），别当成市场变化"
    return {
        "version": VERSION,
        "tradeDate": day,
        "shadowId": run["shadow_id"],
        "ok": not failed,
        "gates": items,
        "passed": 9 - len(failed),
        "failed": [i["key"] for i in failed],
        "poolIntentCount": intent,
        "poolIntentCause": intent_cause,
        "shrinkRatio": round(shrink, 6) if shrink is not None else None,
        "prevShadowDate": prev[0] if prev else None,
        "passStreak": pass_streak,
        "healthStreak": health_streak,
        "allPassStreak": all_pass_streak,
        "needMoreDays": need_more,
        "health": health,
        "summary": summary,
        "switchReady": (9 - len(failed)) == 9 and all_pass_streak >= 5,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="9 条切换门槛自动评估")
    ap.add_argument("--date", default=None, help="交易日，默认今天")
    ap.add_argument("--db", default=None, help="库路径")
    ap.add_argument("--json-out", default=None, help="结果 JSON 输出路径")
    a = ap.parse_args(argv)
    day = a.date or dt.date.today().isoformat()
    cfg = signal_env.load_cfg()
    if not sp.is_enabled(cfg):
        print("[gate] 双轨影子开关关闭（信号.双轨影子.开启=false），跳过评估")
        return 2
    conn = store.connect(signal_env.resolve_db(cfg, a.db))
    try:
        res = evaluate(conn, day)
    finally:
        conn.close()

    if res.get("error"):
        print("[gate] %s：%s" % (day, res["error"]))
        return 1
    for i in res["gates"]:
        print("[gate] %s %-26s 规则 %-22s %s"
              % ("PASS" if i["pass"] else "FAIL", i["label"], i["rule"],
                 "通过" if i["pass"] else "不通过"))
    print("[gate] 健康闸近日：" + "、".join(
        "%s=%s" % (h["date"], "绿" if h["ok"] else "红") for h in res["health"]))
    print("[gate] " + res["summary"])
    print("[gate] 切换判据：" + ("可以切换（9/9 且连续 5 天）" if res["switchReady"]
                              else "还不能切（还需 %d 天）" % res["needMoreDays"]))
    # 【2026-12-16 修】日更链调用时不带 --json-out，原来只在显式传参时才落盘，
    #   导致 data/shadow/gate/ 停在 11-05（页面自愈卡一直显示旧门槛日）。
    #   现在默认每天都写 data/shadow/gate/YYYYMMDD.json，--json-out 仍可覆盖。
    json_out = a.json_out or os.path.join(
        ROOT, "data", "shadow", "gate", day.replace("-", "") + ".json")
    if json_out:
        os.makedirs(os.path.dirname(os.path.abspath(json_out)), exist_ok=True)
        with open(json_out, "w", encoding="utf-8") as fh:
            json.dump(res, fh, ensure_ascii=False, indent=2)
        print("[gate] 结果 → %s" % json_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
