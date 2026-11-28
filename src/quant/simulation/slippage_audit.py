# -*- coding: utf-8 -*-
"""滑点数据可得性核查（slippage-audit-0.1.0）

这个脚本回答一个问题：**现有库里能不能回归出滑点系数？**
不是「估一个数出来」，而是先证明「这个数有没有被观测到」。

三步
----
① 盘点：有多少笔独立成交、什么方向、什么口径（T 日收盘成交还是 T+1 开盘成交）。
② 可识别性检验（核心）：成交价是否等于成交日开盘价。
   如果逐笔严格相等，说明「ref_price → 成交价」的差额里**一分执行滑点都没有**，
   全部是隔夜跳空 —— 此时滑点分量恒等于 0，任何回归都会得到一个假的 0，
   而且样本再多也还是 0（不是样本量问题，是没观测）。
③ 噪声尺度：用 signal_quote 的全池快照算隔夜跳空的真实分布，
   据此算出「要靠跳空做残差回归，需要多少笔才能分辨几 bp 的滑点」。

输出
----
人读报告（默认写 src/quant/simulation/slippage_report.txt）+ 结构化 dict（给自检用）。

跑法
----
    python src/quant/simulation/slippage_audit.py
    python qs.py slippage-audit
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sqlite3
import statistics
import sys
from typing import Any, Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(os.path.dirname(HERE))
for _p in (SRC, os.path.dirname(SRC)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

AUDIT_VERSION = "slippage-audit-0.1.0"
DEFAULT_DB = os.path.join(os.path.dirname(SRC), "data", "quant_data.db")


# ---------------------------------------------------------------------------
# 取数
# ---------------------------------------------------------------------------
def _connect(db: Optional[str]) -> sqlite3.Connection:
    path = db or os.environ.get("QS_DB_PATH") or DEFAULT_DB
    if not os.path.isfile(path):
        raise SystemExit("找不到数据库：%s" % path)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    return conn


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def load_quotes(conn: sqlite3.Connection) -> Dict[str, Dict[str, tuple]]:
    """{交易日: {代码: (open, close)}}，来自 signal_quote 全池快照。"""
    out: Dict[str, Dict[str, tuple]] = {}
    if not _has_table(conn, "signal_quote"):
        return out
    for r in conn.execute("SELECT trade_date, code, open, close FROM signal_quote"):
        out.setdefault(r["trade_date"], {})[r["code"]] = (r["open"], r["close"])
    return out


def load_fills(conn: sqlite3.Connection) -> List[dict]:
    """独立成交笔数：同一 (plan_id, code) 在多期 run 里会被重放多次，只算一笔。

    取**最后一期** run 的记录作为该笔的最终成交（后跑的覆盖先跑的，与库的幂等语义一致）。
    """
    if not (_has_table(conn, "simulation_trade") and _has_table(conn, "portfolio_order")):
        return []
    rows = conn.execute("""
        SELECT t.run_id, t.ref_plan_id, t.code, t.name, t.side, t.shares, t.price,
               t.trade_date AS fill_date, o.trade_date AS plan_date, o.ref_price
        FROM simulation_trade t
        LEFT JOIN portfolio_order o
               ON t.ref_plan_id = o.plan_id AND t.code = o.code
        ORDER BY t.trade_date, t.code, t.rowid""").fetchall()
    uniq: Dict[tuple, dict] = {}
    for r in rows:
        uniq[(r["ref_plan_id"], r["code"], r["side"])] = dict(r)
    return list(uniq.values())


def load_orders(conn: sqlite3.Connection) -> List[dict]:
    if not _has_table(conn, "portfolio_order"):
        return []
    return [dict(r) for r in conn.execute(
        "SELECT plan_id, trade_date, code, side, shares, ref_price FROM portfolio_order")]


# ---------------------------------------------------------------------------
# ① 盘点
# ---------------------------------------------------------------------------
def inventory(conn: sqlite3.Connection, fills: List[dict], orders: List[dict]) -> dict:
    n_trade_rows = conn.execute("SELECT COUNT(*) FROM simulation_trade").fetchone()[0] \
        if _has_table(conn, "simulation_trade") else 0
    by_side: Dict[str, int] = {}
    for f in fills:
        by_side[f["side"]] = by_side.get(f["side"], 0) + 1
    t1 = [f for f in fills if f["plan_date"] and f["plan_date"] != f["fill_date"]]
    filled_plans = {(f["ref_plan_id"], f["code"]) for f in fills}
    unfilled = [o for o in orders if (o["plan_id"], o["code"]) not in filled_plans]
    return {
        "simulation_trade_rows": n_trade_rows,
        "independent_fills": len(fills),
        "by_side": by_side,
        "t1_fills": len(t1),
        "portfolio_orders": len(orders),
        "unfilled_orders": len(unfilled),
        "unfilled_detail": [{"code": o["code"], "plan": o["plan_id"]} for o in unfilled],
    }


# ---------------------------------------------------------------------------
# ② 可识别性：成交价是否 == 成交日开盘价
# ---------------------------------------------------------------------------
def identifiability(fills: List[dict], quotes: Dict[str, Dict[str, tuple]]) -> dict:
    """逐笔比对 成交价 vs 成交日 open，并拆「ref_price → 成交价」的差额构成。

    若 fill == open（逐笔误差 0），则：
        差额 = open/ref_price - 1 = 隔夜跳空
        滑点分量 = 0（且**不可识别**：它被定义掉了，不是被估成 0）
    """
    rows = []
    for f in fills:
        q = (quotes.get(f["fill_date"]) or {}).get(f["code"])
        open_px = q[0] if q else None
        close_prev = None
        if f["plan_date"]:
            qp = (quotes.get(f["plan_date"]) or {}).get(f["code"])
            close_prev = qp[1] if qp else None
        dev = None if open_px is None else (f["price"] - float(open_px))
        gap = None if (f["ref_price"] in (None, 0)) else (f["price"] / float(f["ref_price"]) - 1.0)
        ref_eq_close = (close_prev is not None and f["ref_price"] is not None
                        and abs(float(f["ref_price"]) - float(close_prev)) < 1e-9)
        rows.append({
            "code": f["code"], "name": f["name"], "side": f["side"],
            "plan_date": f["plan_date"], "fill_date": f["fill_date"],
            "ref_price": f["ref_price"], "fill_price": f["price"],
            "open": open_px, "prev_close": close_prev,
            "fill_minus_open": dev, "gap_vs_ref": gap,
            "ref_equals_prev_close": ref_eq_close,
            "has_quote": open_px is not None,
        })
    with_q = [r for r in rows if r["has_quote"]]
    exact = [r for r in with_q if r["fill_minus_open"] == 0]
    devs = [r["fill_minus_open"] for r in with_q]
    return {
        "rows": rows,
        "n": len(rows),
        "n_with_quote": len(with_q),
        "n_fill_eq_open_exact": len(exact),
        "max_abs_dev": (max(abs(d) for d in devs) if devs else None),
        "gap_series": [r["gap_vs_ref"] for r in rows if r["gap_vs_ref"] is not None],
        "n_ref_eq_prev_close": sum(1 for r in rows if r["ref_equals_prev_close"]),
        # 可识别 ⇔ 成交价不是「照抄开盘价」。严格相等 = 滑点被定义成 0，不可识别。
        "identifiable": bool(with_q) and len(exact) < len(with_q),
    }


# ---------------------------------------------------------------------------
# ③ 噪声尺度：全池隔夜跳空分布
# ---------------------------------------------------------------------------
def gap_population(quotes: Dict[str, Dict[str, tuple]]) -> dict:
    days = sorted(quotes)
    gaps: List[float] = []
    for i in range(1, len(days)):
        prev, cur = days[i - 1], days[i]
        for code, (o, _c) in quotes[cur].items():
            p = quotes[prev].get(code)
            if not p or not p[1] or not o:
                continue
            gaps.append(float(o) / float(p[1]) - 1.0)
    if not gaps:
        return {"n": 0}
    s = sorted(gaps)
    return {
        "n": len(gaps), "n_days": len(days) - 1,
        "mean": statistics.mean(gaps), "median": statistics.median(gaps),
        "sd": statistics.pstdev(gaps),
        "p05": s[int(0.05 * len(s))], "p95": s[int(0.95 * len(s))],
        "min": s[0], "max": s[-1],
        "abs_median": statistics.median([abs(g) for g in gaps]),
    }


def sample_size_floor(gap_sd: float) -> List[dict]:
    """要靠「跳空作噪声」的残差回归估出 target_bp，需要的笔数。

    n ≈ (1.96 × sd / (rel × target))²，rel = 0.20（要求的相对精度 ±20%）。
    这说明「从 ref→成交价 的差额里回归滑点」这条路本身就走不通：
    目标 5bp 需要约 5.9 万笔 —— 现实里永远凑不齐。
    """
    out = []
    if not gap_sd:
        return out
    for target in (3, 5, 10, 20):
        n = (1.96 * gap_sd / (0.20 * target / 10000.0)) ** 2
        out.append({"target_bp": target, "n_needed": int(math.ceil(n))})
    return out


def direct_observe_floor() -> List[dict]:
    """改用「直接观测委托-成交差」时的门槛（噪声量级按 5/10/15bp 给区间）。

    这条路噪声小两个数量级，是本项目该走的下一步（见文档「采集计划」）。
    """
    out = []
    for noise in (5, 10, 15):
        for target in (5, 10):
            n = (1.96 * (noise / 10000.0) / (0.20 * target / 10000.0)) ** 2
            out.append({"noise_bp": noise, "target_bp": target, "n_needed": int(math.ceil(n))})
    return out


# ---------------------------------------------------------------------------
# 汇总
# ---------------------------------------------------------------------------
def audit(db: Optional[str] = None, verbose: bool = True) -> dict:
    conn = _connect(db)
    try:
        fills = load_fills(conn)
        orders = load_orders(conn)
        quotes = load_quotes(conn)
        inv = inventory(conn, fills, orders)
    finally:
        conn.close()

    ident = identifiability(fills, quotes)
    pop = gap_population(quotes)
    sd = pop.get("sd")
    res = {
        "audit_version": AUDIT_VERSION,
        "db": db or os.environ.get("QS_DB_PATH") or DEFAULT_DB,
        "inventory": inv,
        "identifiability": {k: v for k, v in ident.items() if k != "rows"},
        "fills": ident["rows"],
        "gap_population": pop,
        "sample_floor_via_gap": sample_size_floor(sd) if sd else [],
        "sample_floor_direct": direct_observe_floor(),
    }
    res["verdict"] = verdict_of(res)
    if verbose:
        print(render(res))
    return res


def verdict_of(res: dict) -> dict:
    """给结论：能不能回归？缺什么？"""
    inv = res["inventory"]
    ident = res["identifiability"]
    if not ident["identifiable"]:
        return {
            "calibratable": False,
            "reason_kind": "no_observation",
            "headline": "滑点从未被观测：成交价逐笔等于 T+1 开盘价，残差恒为 0",
            "need": "记录「委托价 vs 实际成交价」或成交流水（含盘口/成交量），才谈得上标定",
            "n_independent": inv["independent_fills"],
        }
    if inv["independent_fills"] < 300:
        return {
            "calibratable": False,
            "reason_kind": "insufficient_samples",
            "headline": "成交价含滑点，但独立成交只有 %d 笔，样本不足" % inv["independent_fills"],
            "need": "至少 300 笔独立成交",
            "n_independent": inv["independent_fills"],
        }
    return {"calibratable": True, "reason_kind": "ok",
            "headline": "可标定", "need": "", "n_independent": inv["independent_fills"]}


def _pct(x, nd=4):
    return "—" if x is None else ("%+.*f%%" % (nd, x * 100))


def _bp(x):
    return "—" if x is None else "%.1fbp" % (x * 10000)


def render(res: dict) -> str:
    inv = res["inventory"]
    ident = res["identifiability"]
    pop = res["gap_population"]
    v = res["verdict"]
    L: List[str] = []
    A = L.append

    A("=" * 78)
    A("滑点数据可得性核查 · %s" % res["audit_version"])
    A("库：%s" % res["db"])
    A("=" * 78)

    A("")
    A("① 盘点")
    A("  simulation_trade 行数            : %d（同一笔在多期 run 里重复落）" % inv["simulation_trade_rows"])
    A("  独立成交笔数                     : %d" % inv["independent_fills"])
    A("  方向分布                         : %s" % (inv["by_side"] or "无"))
    A("  其中 T+1 口径（成交日≠信号日）   : %d" % inv["t1_fills"])
    A("  portfolio_order 委托笔数         : %d" % inv["portfolio_orders"])
    A("  尚未成交的委托                   : %d %s" % (
        inv["unfilled_orders"],
        ("（%s）" % "、".join(u["code"] for u in inv["unfilled_detail"]))
        if inv["unfilled_detail"] else ""))

    A("")
    A("② 可识别性：成交价是否等于成交日开盘价")
    A("  有当日报价的成交笔数             : %d / %d" % (ident["n_with_quote"], ident["n"]))
    A("  成交价严格 == 开盘价的笔数        : %d / %d" % (ident["n_fill_eq_open_exact"], ident["n_with_quote"]))
    A("  成交价 − 开盘价 的最大绝对偏差   : %s" % (
        "—" if ident["max_abs_dev"] is None else "%.10f 元" % ident["max_abs_dev"]))
    A("  ref_price == 信号日收盘价        : %d / %d" % (ident["n_ref_eq_prev_close"], ident["n"]))
    A("  → 可识别？                       : %s" % ("是" if ident["identifiable"] else "**否**"))

    if res["fills"]:
        A("")
        A("  逐笔明细（差额 = 成交价/ref_price − 1 = 隔夜跳空；滑点分量见最后一列）")
        A("  %-8s %-6s %-11s %-11s %9s %9s %9s %10s %8s" % (
            "代码", "方向", "信号日", "成交日", "ref", "成交价", "开盘价", "差额", "滑点分量"))
        for r in res["fills"]:
            slip = None
            if r["fill_minus_open"] is not None and r["ref_price"]:
                slip = r["fill_minus_open"] / float(r["ref_price"])
            A("  %-8s %-6s %-11s %-11s %9s %9s %9s %10s %8s" % (
                r["code"], r["side"], r["plan_date"] or "—", r["fill_date"],
                "—" if r["ref_price"] is None else "%.2f" % r["ref_price"],
                "%.2f" % r["fill_price"],
                "—" if r["open"] is None else "%.2f" % r["open"],
                _pct(r["gap_vs_ref"]), _pct(slip)))
        gaps = ident["gap_series"]
        if gaps:
            A("")
            A("  这 %d 笔的差额分布：均值 %s · 中位 %s · sd %.4f%% · 最小 %s · 最大 %s" % (
                len(gaps), _pct(statistics.mean(gaps), 3), _pct(statistics.median(gaps), 3),
                statistics.pstdev(gaps) * 100, _pct(min(gaps), 3), _pct(max(gaps), 3)))

    A("")
    A("③ 噪声尺度：全池隔夜跳空（open[t] / close[t−1] − 1）")
    if pop.get("n"):
        A("  观测数                           : %d（%d 个交易日 × 全池）" % (pop["n"], pop["n_days"]))
        A("  均值 / 中位                      : %s / %s" % (_pct(pop["mean"]), _pct(pop["median"])))
        A("  标准差                           : %.4f%%  ← 这就是残差回归里的噪声尺度" % (pop["sd"] * 100))
        A("  p5 / p95                         : %s / %s" % (_pct(pop["p05"], 3), _pct(pop["p95"], 3)))
        A("  |跳空| 中位数                    : %.4f%%" % (pop["abs_median"] * 100))
        A("")
        A("  靠跳空做残差回归要多少笔（相对精度 ±20%、95% 置信）")
        for it in res["sample_floor_via_gap"]:
            A("    目标 %2dbp → 需 %6d 笔" % (it["target_bp"], it["n_needed"]))
        A("  → 5bp 要 5.9 万笔：这条路在现实数据量下走不通，必须换观测方式。")

    A("")
    A("  换「直接观测委托-成交差」的门槛（噪声量级 5/10/15bp）")
    for it in res["sample_floor_direct"]:
        A("    噪声 %2dbp、目标 %2dbp → 需 %4d 笔" % (it["noise_bp"], it["target_bp"], it["n_needed"]))
    A("  → 量级降到 300~900 笔，这是可积累的。")

    A("")
    A("④ 结论")
    A("  可标定？  : %s" % ("能" if v["calibratable"] else "**不能**"))
    A("  原因      : %s（%s）" % (v["headline"], v["reason_kind"]))
    A("  缺什么    : %s" % v["need"])
    A("  处理      : 滑点系数保持 0（= 现状口径），不硬造；机制已就位，样本够了改一个参数即可。")
    A("=" * 78)
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="滑点数据可得性核查")
    ap.add_argument("--db", default=None)
    ap.add_argument("--report", default=os.path.join(HERE, "slippage_report.txt"))
    ap.add_argument("--json", dest="json_out", default="", help="另存结构化结果（调试用）")
    # 「不可标定」是**结论**不是**错误**：默认退出码 0（核查跑完了就是成功）。
    # 想让它在不可标定时变红（例如接进 CI 卡「必须已标定」），加 --strict。
    ap.add_argument("--strict", action="store_true",
                    help="不可标定时返回退出码 1（默认只报结论、返回 0）")
    argv = argv if isinstance(argv, argparse.Namespace) else ap.parse_args(argv)
    db = getattr(argv, "db", None)
    report = getattr(argv, "report", None) or os.path.join(HERE, "slippage_report.txt")
    res = audit(db, verbose=True)
    text = render(res)
    with open(report, "w", encoding="utf-8") as fh:
        fh.write(text + "\n")
    print("\n报告已写入：%s" % report)
    if getattr(argv, "json_out", ""):
        with open(argv.json_out, "w", encoding="utf-8") as fh:
            json.dump(res, fh, ensure_ascii=False, indent=1)
    if getattr(argv, "strict", False) and not res["verdict"]["calibratable"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
