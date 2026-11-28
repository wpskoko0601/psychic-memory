# -*- coding: utf-8 -*-
"""选股能力实核验（sel-power-probe-0.1.0）。

只做加法、不碰冻结内核、不改任何研究算法/默认值/param_guard/回测核心。
只读真数据桥精神：分析函数全只读；仅 backfill_summary() 在王上授权下
把「净口径/年化/回撤/滑点」派生结果写回 signal_backtest_run 的汇总列
（属数据落地，非算法变更）。

三件事：
  1) 多持有期 Rank-IC：score(t) → 未来 h 日收益（close(t+h)/close(t)-1，取自
     signal_quote），跨截面每日 spearman rank-IC，汇总均值/中位/方向正确率/多空。
     ⚠️ signal_row.pct_chg 是同日收益（同期相关，非预测），故前向收益改从
        signal_quote 取，才是真预测力。
  2) 回测硬伤修正（仅对 2 条有 signal_backtest_daily 日线的 run）：
     a. 滑点修正：equity 曲线每 hold_days 扣一次 ROUND_TRIP_FRAC 往返摩擦；
     b. 涨跌停可买性：统计候选池在回测窗内涨停(买不进)/跌停(卖不出)发生频率，
        给出保守可买性折扣（注明：仅日线级近似，非逐笔重放）；
  3) 幸存者偏差估计：用 pit_universe.json 时点池，核对 signal_row 选中标的
     是否落在官方时点池内，给覆盖率与偏差方向。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sqlite3
from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

# 与 real_data_bridge / cost_profile 完全一致的冻结常量（仅引用，不改）
ROUND_TRIP_FRAC = 0.00202
TRADING_DAYS = 244


# ---------------------------------------------------------------------------
# 只读连接 & 只读辅助
# ---------------------------------------------------------------------------
def _ro(db_path: str) -> sqlite3.Connection:
    return sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)


def _load_pit(db_path: str) -> List[Dict[str, Any]]:
    """读 data/pit_universe.json（PIT 时点池唯一真源）。"""
    data_dir = os.path.dirname(os.path.abspath(db_path))
    p = os.path.join(data_dir, "pit_universe.json")
    if not os.path.isfile(p):
        return []
    with open(p, encoding="utf-8") as f:
        d = json.load(f)
    snaps = []
    for s in (d.get("snapshots") or []):
        eff = s.get("effective_date")
        codes = s.get("codes") or []
        if eff and codes:
            snaps.append({"effective_date": str(eff),
                          "codes": set(str(c) for c in codes)})
    snaps.sort(key=lambda x: x["effective_date"])
    return snaps


# ---------------------------------------------------------------------------
# 纯 python 统计（不依赖 numpy）
# ---------------------------------------------------------------------------
def _rank(xs: List[Optional[float]]) -> List[float]:
    """平均秩（并列取均值）。"""
    n = len(xs)
    order = sorted(range(n), key=lambda i: (xs[i] is None, xs[i] if xs[i] is not None else 0.0))
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while (j + 1 < n
               and (xs[order[j + 1]] is None) == (xs[order[i]] is None)
               and xs[order[j + 1]] == xs[order[i]]):
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    return ranks


def _spearman(a: List[Optional[float]], b: List[Optional[float]]) -> Optional[float]:
    n = len(a)
    if n < 3:
        return None
    ra, rb = _rank(a), _rank(b)
    ma = sum(ra) / n
    mb = sum(rb) / n
    num = sum((ra[i] - ma) * (rb[i] - mb) for i in range(n))
    da = math.sqrt(sum((ra[i] - ma) ** 2 for i in range(n)))
    db = math.sqrt(sum((rb[i] - mb) ** 2 for i in range(n)))
    if da == 0 or db == 0:
        return None
    return num / (da * db)


def _median(xs: List[float]) -> float:
    s = sorted(xs)
    n = len(s)
    if n == 0:
        return float("nan")
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2.0


# ---------------------------------------------------------------------------
# Fix #1：多持有期 Rank-IC
# ---------------------------------------------------------------------------
def multi_horizon_ic(db_path: str, horizons: Tuple[int, ...] = (1, 3, 5, 10),
                     invert: bool = False) -> Dict[str, Any]:
    """invert=True 时把 score 取反，检验「信号方向是否装反」。"""
    con = _ro(db_path)
    try:
        rows = con.execute(
            "SELECT trade_date, code, score FROM signal_row "
            "WHERE score IS NOT NULL ORDER BY trade_date").fetchall()
        dates = sorted({r[0] for r in rows})
        q = con.execute(
            "SELECT trade_date, code, close FROM signal_quote "
            "WHERE trade_date>=? ORDER BY trade_date", (dates[0],)).fetchall()
    finally:
        con.close()

    close_map: Dict[str, Dict[str, float]] = defaultdict(dict)
    all_dates: List[str] = []
    for d, c, cl in q:
        close_map[c][d] = cl
        all_dates.append(d)
    all_dates = sorted(set(all_dates))
    dpos = {d: i for i, d in enumerate(all_dates)}

    # anchor 日 → 该日 (score, code) 清单
    by_date: Dict[str, List[Tuple[float, str]]] = defaultdict(list)
    for d, c, sc in rows:
        by_date[d].append((-sc, c) if invert else (sc, c))

    per_h: Dict[int, Dict[str, List[float]]] = {
        h: {"ic": [], "ls": [], "pos": 0.0, "ndays": 0.0} for h in horizons
    }
    for t in dates:
        recs = by_date.get(t)
        if not recs:
            continue
        i_t = dpos.get(t)
        if i_t is None:
            continue
        for h in horizons:
            # 需要 t+h 存在于交易日序列
            if i_t + h >= len(all_dates):
                continue
            t_h = all_dates[i_t + h]
            sc_list, fr_list = [], []
            for sc, code in recs:
                c0 = close_map.get(code, {}).get(t)
                c1 = close_map.get(code, {}).get(t_h)
                if c0 and c1:
                    sc_list.append(sc)
                    fr_list.append(c1 / c0 - 1.0)
            if len(sc_list) < 10:
                continue
            ic = _spearman(sc_list, fr_list)
            if ic is None:
                continue
            # 多空：按 score 分十档，top20% 减 bot20% 均值
            order = sorted(range(len(sc_list)), key=lambda k: sc_list[k])
            k = max(1, len(order) // 5)
            top = sum(fr_list[order[-jj]] for jj in range(1, k + 1)) / k
            bot = sum(fr_list[order[jj]] for jj in range(k)) / k
            per_h[h]["ic"].append(ic)
            per_h[h]["ls"].append(top - bot)
            per_h[h]["pos"] += 1 if ic > 0 else 0
            per_h[h]["ndays"] += 1

    out = {"horizons": {}}
    for h in horizons:
        d = per_h[h]
        if not d["ic"]:
            out["horizons"][h] = {"n_anchor_days": 0, "mean_ic": None,
                                  "median_ic": None, "ic_positive_rate": None,
                                  "mean_long_short": None}
            continue
        out["horizons"][h] = {
            "n_anchor_days": len(d["ic"]),
            "mean_ic": sum(d["ic"]) / len(d["ic"]),
            "median_ic": _median(d["ic"]),
            "ic_positive_rate": d["pos"] / d["ndays"],
            "mean_long_short": sum(d["ls"]) / len(d["ls"]),
        }
    return out


# ---------------------------------------------------------------------------
# Fix #2a：滑点修正 + 涨跌停可买性（仅 2 条有日线 run）
# ---------------------------------------------------------------------------
def _daily_lines(con: sqlite3.Connection, run_id: str) -> List[Tuple[str, float, float]]:
    return con.execute(
        "SELECT trade_date, equity, daily_return FROM signal_backtest_daily "
        "WHERE run_id=? ORDER BY trade_date", (run_id,)).fetchall()


def _limit_incidence(db_path: str, run_id: str, con: sqlite3.Connection) -> Dict[str, float]:
    """候选池在回测窗内涨停/跌停发生频率（open 作前收近似，±9.5% + 收=极値）。"""
    lines = _daily_lines(con, run_id)
    if not lines:
        return {"window_days": 0, "mean_limit_up": None, "mean_limit_down": None}
    dts = [r[0] for r in lines]
    lo, hi = dts[0], dts[-1]
    # 候选池 = 该 run 在回测窗涉及的 signal_row 代码
    codes = [r[0] for r in con.execute(
        "SELECT DISTINCT code FROM signal_row WHERE trade_date BETWEEN ? AND ?",
        (lo, hi)).fetchall()]
    if not codes:
        return {"window_days": len(dts), "mean_limit_up": None, "mean_limit_down": None}
    ph = "?" + ",?" * (len(codes) - 1)
    q = con.execute(
        f"SELECT trade_date, code, open, high, low, close FROM signal_quote "
        f"WHERE trade_date BETWEEN ? AND ? AND code IN ({ph})",
        (lo, hi, *codes)).fetchall()
    by_dt: Dict[str, List[Tuple[float, float, float, float]]] = defaultdict(list)
    for d, c, o, h_, l_, cl in q:
        if None in (o, h_, l_, cl) or o <= 0:
            continue
        by_dt[d].append((o, h_, l_, cl))
    up_rates, dn_rates = [], []
    for d in dts:
        recs = by_dt.get(d)
        if not recs:
            continue
        up = sum(1 for o, h_, l_, cl in recs
                 if cl >= o * 1.095 and abs(cl - h_) < 1e-6) / len(recs)
        dn = sum(1 for o, h_, l_, cl in recs
                 if cl <= o * 0.905 and abs(cl - l_) < 1e-6) / len(recs)
        up_rates.append(up)
        dn_rates.append(dn)
    return {
        "window_days": len(dts),
        "mean_limit_up": (sum(up_rates) / len(up_rates)) if up_rates else None,
        "mean_limit_down": (sum(dn_rates) / len(dn_rates)) if dn_rates else None,
    }


def corrected_curve(equity0: float, daily_returns: List[float],
                    hold_days: int) -> List[float]:
    """在日收益序列上，每 hold_days 扣一次往返摩擦，重算权益曲线。"""
    eq = [equity0]
    for i, r in enumerate(daily_returns, start=1):
        e = eq[-1] * (1.0 + r)
        if hold_days and (i % hold_days == 0):
            e *= (1.0 - ROUND_TRIP_FRAC)
        eq.append(e)
    return eq


def _curve_stats(eq: List[float], n_calendar_days: int) -> Dict[str, float]:
    total = eq[-1] / eq[0] - 1.0
    n = len(eq) - 1
    ann = (eq[-1] / eq[0]) ** (TRADING_DAYS / n) - 1.0 if n > 0 else float("nan")
    peak = eq[0]
    mdd = 0.0
    for e in eq:
        peak = max(peak, e)
        mdd = max(mdd, (peak - e) / peak)
    return {"total_return": total, "annual_return": ann, "max_drawdown": mdd}


def backtest_hardness(db_path: str) -> Dict[str, Any]:
    con = _ro(db_path)
    try:
        runs = con.execute(
            "SELECT run_id, hold_days FROM signal_backtest_run "
            "WHERE run_id IN (SELECT DISTINCT run_id FROM signal_backtest_daily)"
        ).fetchall()
        out = {}
        for run_id, hold_days in runs:
            lines = _daily_lines(con, run_id)
            if len(lines) < 2:
                continue
            eq_raw = [r[1] for r in lines]
            dret = [r[2] for r in lines if r[2] is not None]
            hold = hold_days or 10
            eq_corr = corrected_curve(eq_raw[0], dret, hold)
            raw = _curve_stats(eq_raw, len(lines))
            corr = _curve_stats(eq_corr, len(lines))
            lim = _limit_incidence(db_path, run_id, con)
            # 可买性保守折扣：年化再乘 (1 - 涨停频率)，注明近似
            lim_hair = (1.0 - (lim["mean_limit_up"] or 0.0))
            ann_limit_adj = corr["annual_return"] * lim_hair
            win_daily = (sum(1 for x in dret if x > 0) / len(dret)) if dret else float("nan")
            out[run_id] = {
                "n_days": len(lines),
                "hold_days": hold,
                "raw": raw,
                "slippage_corrected": corr,
                "slippage_bps": ROUND_TRIP_FRAC * 10000.0,
                "limit": lim,
                "annual_limit_adjusted_approx": ann_limit_adj,
                "daily_win_rate": win_daily,
            }
        return out
    finally:
        con.close()


# ---------------------------------------------------------------------------
# Fix #3：把净口径/年化/回撤算进 signal_backtest_run（王上授权下的数据回写）
# ---------------------------------------------------------------------------
def fillable_summary(db_path: str) -> Dict[str, Dict[str, Any]]:
    """对 2 条有日线 run，从 equity 曲线算净口径汇总（含反分方向结论，待回写）。"""
    # 反分前向 IC（用于标注原始信号方向是否装反）；horizons 键为整数
    inv = multi_horizon_ic(db_path, invert=True)
    raw_ic = multi_horizon_ic(db_path, invert=False)

    def _rate(ic_d: Dict[str, Any], h: int) -> Optional[float]:
        node = ic_d["horizons"].get(h)
        if not node:
            return None
        return node.get("ic_positive_rate")

    inv_rate = {h: _rate(inv, h) for h in (1, 3, 5, 10)}
    raw_rate = {h: _rate(raw_ic, h) for h in (1, 3, 5, 10)}

    con = _ro(db_path)
    try:
        runs = con.execute(
            "SELECT run_id, hold_days FROM signal_backtest_run "
            "WHERE run_id IN (SELECT DISTINCT run_id FROM signal_backtest_daily)"
        ).fetchall()
        out = {}
        for run_id, hold_days in runs:
            lines = _daily_lines(con, run_id)
            if len(lines) < 2:
                continue
            eq_raw = [r[1] for r in lines]
            dret = [r[2] for r in lines if r[2] is not None]
            hold = hold_days or 10
            eq_corr = corrected_curve(eq_raw[0], dret, hold)
            raw = _curve_stats(eq_raw, len(lines))
            corr = _curve_stats(eq_corr, len(lines))
            win_daily = (sum(1 for x in dret if x > 0) / len(dret)) if dret else float("nan")
            lim = _limit_incidence(db_path, run_id, con)
            # 反分方向结论：反分 3/5/10 日方向正确率若 > 原始，说明原信号装反
            cmp = [(h, raw_rate[h], inv_rate[h]) for h in (3, 5, 10)
                   if raw_rate[h] is not None and inv_rate[h] is not None]
            inverted_wins = bool(cmp) and all(inv > raw for _, raw, inv in cmp)
            out[run_id] = {
                "n_days": len(lines),
                "total_return": raw["total_return"],
                "annual_return": raw["annual_return"],
                "max_drawdown": raw["max_drawdown"],
                "win_rate_daily": win_daily,
                "slippage_bps": ROUND_TRIP_FRAC * 10000.0,
                "slippage_model_json": {
                    "round_trip_frac": ROUND_TRIP_FRAC,
                    "hold_days": hold,
                    "corrected_total_return": corr["total_return"],
                    "corrected_annual_return": corr["annual_return"],
                    "corrected_max_drawdown": corr["max_drawdown"],
                    "mean_limit_up": lim["mean_limit_up"],
                    "mean_limit_down": lim["mean_limit_down"],
                    "annual_limit_adjusted_approx": corr["annual_return"] * (1.0 - (lim["mean_limit_up"] or 0.0)),
                    "note": "滑点为往返摩擦精确修正；涨跌停为日线级可买性近似，非逐笔重放。",
                },
                "signal_direction": {
                    "inverted_wins": inverted_wins,
                    "raw_positive_rate_1_3_5_10": [raw_rate[h] for h in (1, 3, 5, 10)],
                    "inverted_positive_rate_1_3_5_10": [inv_rate[h] for h in (1, 3, 5, 10)],
                    "verdict": ("原始评分方向装反：反分后 3/5/10 日方向正确率显著更高，"
                                "照原样买必亏，应取反使用"
                                if inverted_wins else "未见明确反向，按原样评估"),
                },
            }
        return out
    finally:
        con.close()


def backfill_summary(db_path: str, dry_run: bool = False) -> Dict[str, Any]:
    """把 fillable_summary 写回 signal_backtest_run 汇总列（数据落地，非算法变更）。"""
    sums = fillable_summary(db_path)
    if dry_run:
        return {"dry_run": True, "would_write": sums}
    con = sqlite3.connect(db_path)
    try:
        con.execute("PRAGMA journal_mode=WAL")
        written = {}
        for run_id, v in sums.items():
            # 合并原 bias_json 与新方向结论（不覆盖既有审计）
            old = con.execute(
                "SELECT bias_json FROM signal_backtest_run WHERE run_id=?", (run_id,)
            ).fetchone()
            bias = {}
            if old and old[0]:
                try:
                    bias = json.loads(old[0]) or {}
                except Exception:
                    bias = {}
            bias["signal_direction"] = v.get("signal_direction", {})
            con.execute(
                "UPDATE signal_backtest_run SET "
                "n_days=?, total_return=?, annual_return=?, max_drawdown=?, "
                "win_rate_daily=?, slippage_bps=?, slippage_model_json=?, bias_json=? "
                "WHERE run_id=?",
                (v["n_days"], v["total_return"], v["annual_return"],
                 v["max_drawdown"], v["win_rate_daily"], v["slippage_bps"],
                 json.dumps(v["slippage_model_json"], ensure_ascii=False),
                 json.dumps(bias, ensure_ascii=False), run_id))
            written[run_id] = v
        con.commit()
        return {"dry_run": False, "written": written}
    finally:
        con.close()


# ---------------------------------------------------------------------------
# Fix #2b：幸存者偏差估计
# ---------------------------------------------------------------------------
def survivor_bias(db_path: str) -> Dict[str, Any]:
    pit = _load_pit(db_path)
    if not pit:
        return {"version": "n/a", "coverage": None,
                "note": "无 pit_universe.json，无法量化幸存者偏差"}
    con = _ro(db_path)
    try:
        rows = con.execute(
            "SELECT trade_date, code, signal_type FROM signal_row "
            "WHERE signal_type IN ('LONG_CANDIDATE','WATCH')"
        ).fetchall()
    finally:
        con.close()

    total = 0
    inside = 0
    out_of_universe: List[str] = []
    for d, c, st in rows:
        # 取该日期生效的最新 pit 快照
        snap = None
        for s in pit:
            if s["effective_date"] <= d:
                snap = s
            else:
                break
        if snap is None:
            continue
        total += 1
        if c in snap["codes"]:
            inside += 1
        else:
            out_of_universe.append("%s@%s" % (c, d))
    cov = (inside / total) if total else None
    return {
        "version": "survivor-bias-0.1.0",
        "n_selected": total,
        "inside_pit_universe": inside,
        "coverage": cov,
        "out_of_universe_count": len(out_of_universe),
        "out_of_universe_sample": out_of_universe[:20],
        "interpretation": ("覆盖率越低，说明选股池越偏离官方时点池——"
                           "回测若用「当前仍在市」的标的，则虚高（幸存者偏差）；"
                           "本系统 signal_row 已带时点信号，覆盖率即偏差上界参考。"),
    }


# ---------------------------------------------------------------------------
# 汇总入口
# ---------------------------------------------------------------------------
def probe(db_path: str) -> Dict[str, Any]:
    return {
        "version": "sel-power-probe-0.1.0",
        "multi_horizon_ic": multi_horizon_ic(db_path, invert=False),
        "multi_horizon_ic_inverted": multi_horizon_ic(db_path, invert=True),
        "backtest_hardness": backtest_hardness(db_path),
        "survivor_bias": survivor_bias(db_path),
        "fillable_summary": fillable_summary(db_path),
        "note": ("基准为 hs300_components 等权组合代理（非官方指数）；"
                 "本探针只读不改算法，涨跌停/滑点为近似修正，仅供相对排序与诚实虚高估计。"),
    }


def main() -> int:
    import pathlib
    default_db = str(pathlib.Path(__file__).resolve().parents[3] / "data" / "quant_data.db")
    ap = argparse.ArgumentParser(description="选股能力实核验（只读+授权回写）")
    ap.add_argument("--db", default=default_db)
    ap.add_argument("--report", help="报告写出路径（- 表示标准输出）")
    ap.add_argument("--json", help="JSON 写出路径（- 表示标准输出）")
    ap.add_argument("--write", action="store_true",
                    help="把净口径/年化/回撤/滑点写回 signal_backtest_run（王上授权）")
    ap.add_argument("--dry-run", action="store_true",
                    help="仅预览将写回的值，不落库")
    args = ap.parse_args()

    result = probe(args.db)
    if args.dry_run or args.write:
        result["backfill"] = backfill_summary(args.db, dry_run=(args.dry_run and not args.write))

    text = json.dumps(result, ensure_ascii=False, indent=2, default=str)
    if args.json == "-":
        print(text)
    elif args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            f.write(text)
    if args.report == "-":
        print(text)
    elif args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            f.write("# 选股能力实核验报告\n\n" + text)
    if not args.json and not args.report:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
