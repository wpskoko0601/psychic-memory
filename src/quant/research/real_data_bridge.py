# -*- coding: utf-8 -*-
"""研究线 · 真数据桥（real-data-bridge-0.1.0）。

为什么要有这一层
----------------
前八件研究模块（oos_diagnostics / cost_stress / portfolio_diag / execution_wear /
survivor_bias / benchmark_attrib / oos_length_gate / param_governance）都是纯函数「法官」，
需要真料才能审案。本桥**只读**现有库表与 PIT 文件，把数据整理成八件法官要的输入形状，
**不写库、不改回测/模拟内核、不碰 param_guard**（守冻结纪律）。

取数来源（均为既有事实，绝不编造）
-------------------------------
  · 策略日收益：simulation_daily.total_value → 逐日对数/简单收益
  · 成交明细：simulation_trade（ref_price / fill_price / fee / side / amount）
  · 因子打分：signal_row（score / factors_json / rank），按 (run_id, trade_date) 段
  · 时点池：data/pit_universe.json（分段 codes）
  · 退市清单：data/delisted/*.csv（幸存者偏差用的「被剔除」参照）
  · 基准代理：hs300_components.csv 等权组合日收益（★代理，非真指数，须明示）
  · 留外天数：holdout_usage / trade_calendar 区间交易日数

纯函数 + 一个只读连接器。连接器的连接才碰 sqlite，但只读不改。
"""

from __future__ import annotations

import json
import os
import sqlite3
from typing import Dict, List, Optional, Sequence, Tuple

try:
    from quant.research import (
        benchmark_attrib as _ba,
        cost_stress as _cs,
        execution_wear as _ew,
        oos_diagnostics as _od,
        survivor_bias as _sb,
        oos_length_gate as _og,
        portfolio_diag as _pd,
        param_governance as _pg,
    )
except ImportError:
    import sys
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    from quant.research import (
        benchmark_attrib as _ba,
        cost_stress as _cs,
        execution_wear as _ew,
        oos_diagnostics as _od,
        survivor_bias as _sb,
        oos_length_gate as _og,
        portfolio_diag as _pd,
        param_governance as _pg,
    )

REAL_DATA_BRIDGE_VERSION = "real-data-bridge-0.2.0"

# 系统级默认滑点（bps），仅作执行磨损情景的基准线，不动内核默认值
DEFAULT_SLIPPAGE_BPS = 5.0


# ---------------------------------------------------------------------------
# 只读连接器（只读不改）
# ---------------------------------------------------------------------------
def _connect(db_path: str):
    return sqlite3.connect("file:%s?mode=ro" % db_path.replace("\\", "/"), uri=True)


# ---------------------------------------------------------------------------
# 策略日收益（含第0位 NaN，对齐 metrics 约定）
# ---------------------------------------------------------------------------
def strategy_daily_returns(db_path: str, run_id: Optional[str] = None) -> List[float]:
    """从 simulation_daily 取某 run 的日收益序列（第0位 NaN）。"""
    con = _connect(db_path)
    try:
        if run_id is None:
            row = con.execute(
                "SELECT run_id FROM simulation_run ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            run_id = row[0] if row else None
        rows = con.execute(
            "SELECT total_value FROM simulation_daily WHERE run_id=? "
            "ORDER BY trade_date", (run_id,)
        ).fetchall()
    finally:
        con.close()
    vals = [r[0] for r in rows]
    out: List[float] = [float("nan")]
    for i in range(1, len(vals)):
        prev = vals[i - 1]
        cur = vals[i]
        out.append((cur - prev) / prev if prev else float("nan"))
    return out


# ---------------------------------------------------------------------------
# 成交明细 → execution_wear / cost_stress 输入
# ---------------------------------------------------------------------------
def trades_from_db(db_path: str, run_id: Optional[str] = None) -> List[Dict]:
    """取 simulation_trade 成交，映射成 execution_wear 要的 dict。

    真库里 ref_price / fill_price 多为 NULL（成交价记在 price、理由记在 reason）。
    规则：ref_price 优先从 reason 解「参考价 X.XX 元」，解不到则用 price 作基线；
    fill_price 用 price（实际成交价）。任一为 0 或非数则跳过，不编造。
    """
    con = _connect(db_path)
    try:
        if run_id is None:
            row = con.execute(
                "SELECT run_id FROM simulation_run ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            run_id = row[0] if row else None
        rows = con.execute(
            "SELECT ref_price, fill_price, side, amount, fee, price, reason "
            "FROM simulation_trade WHERE run_id=?", (run_id,)
        ).fetchall()
    finally:
        con.close()
    import re as _re
    pat = _re.compile(r"参考价\s*([0-9]+\.?[0-9]*)\s*元")
    out = []
    for rp, fp, side, amt, fee, price, reason in rows:
        # 解析参考价（基线）
        ref = None
        if rp is not None and _is_pos(rp):
            ref = float(rp)
        else:
            m = pat.search(str(reason or ""))
            if m:
                ref = float(m.group(1))
        # 实际成交价
        fill = None
        if fp is not None and _is_pos(fp):
            fill = float(fp)
        elif price is not None and _is_pos(price):
            fill = float(price)
        if ref is None or fill is None:
            continue
        out.append({
            "ref_price": ref,
            "fill_price": fill,
            "side": str(side or "buy").lower(),
            "notional": float(amt or 0.0),
            "fee": float(fee or 0.0),
        })
    return out


def _is_pos(v) -> bool:
    try:
        return v is not None and float(v) > 0
    except (TypeError, ValueError):
        return False


# ---------------------------------------------------------------------------
# 基准代理（hs300_components 等权组合日收益，★代理非真指数）
# ---------------------------------------------------------------------------
def proxy_benchmark_returns(db_path: str,
                            components_csv: Optional[str] = None) -> List[float]:
    """用 hs300_components 成分，于 signal_quote 取各成分收盘价算等权组合日收益。

    返回与 strategy_daily_returns 等长的序列（按 simulation_daily 的交易日对齐；
    缺数据的日填 NaN）。★ 明示：这是成分等权代理基准，非沪深300 官方指数序列。
    """
    root = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.dirname(os.path.abspath(__file__)))))
    if components_csv is None:
        components_csv = os.path.join(root, "data", "hs300_components.csv")
    codes = []
    if os.path.exists(components_csv):
        import csv as _csv
        with open(components_csv, encoding="utf-8", newline="") as f:
            for row in _csv.DictReader(f):
                c = str(row.get("code", "")).strip().zfill(6)
                if c:
                    codes.append(c)
    if not codes:
        return [float("nan")]  # 无成分 → 如实返回空，不编指数

    con = _connect(db_path)
    try:
        run_row = con.execute(
            "SELECT run_id FROM simulation_run ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        run_id = run_row[0] if run_row else None
        days = [r[0] for r in con.execute(
            "SELECT trade_date FROM simulation_daily WHERE run_id=? ORDER BY trade_date",
            (run_id,))]
        # 各成分收盘价，按交易日取；缺失用上一可用价前填（forward-fill by last seen）
        price = {c: {} for c in codes}
        for code in codes:
            last = None
            for d, close in con.execute(
                "SELECT trade_date, close FROM signal_quote "
                "WHERE code=? ORDER BY trade_date", (code,)):
                if close is not None:
                    last = close
                if last is not None:
                    price[code][d] = last
    finally:
        con.close()

    # 等权平均「当日有行情的成分」的日收益率（缺数据的成分不计入，不强求 300 全齐）
    out: List[float] = [float("nan")]
    for i in range(1, len(days)):
        d = days[i]
        dp = days[i - 1]
        rets = []
        for c in codes:
            cur = price[c].get(d)
            prev = price[c].get(dp)
            if cur is not None and prev is not None and prev != 0:
                rets.append(cur / prev - 1.0)
        if rets:
            out.append(sum(rets) / len(rets))
        else:
            out.append(float("nan"))
    return out


# ---------------------------------------------------------------------------
# 第一批诊断：benchmark_attrib + cost_stress（直接回答虚高/实亏）
# ---------------------------------------------------------------------------
def diagnose_batch1(db_path: str, run_id: Optional[str] = None) -> dict:
    """对真库跑第一批两件法官，回结构化结果。"""
    strat = strategy_daily_returns(db_path, run_id)
    bench = proxy_benchmark_returns(db_path)
    trades = trades_from_db(db_path, run_id)

    # 成本压力：用真实成交名义额算换手（近似 = 买卖名义额/2 / 初始资金）
    gross = [t["notional"] for t in trades]
    total_notional = sum(gross)
    ba = _ba.attribution(strat, bench)
    # cost_stress 需要 gross_returns 与 turnover；这里用真实换手近似
    # 取 simulation_run 初始资金
    con = _connect(db_path)
    try:
        if run_id is None:
            row = con.execute(
                "SELECT run_id FROM simulation_run ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            run_id = row[0] if row else None
        ic = con.execute(
            "SELECT initial_cash FROM simulation_run WHERE run_id=?", (run_id,)
        ).fetchone()
    finally:
        con.close()
    init_cash = float(ic[0]) if ic else 1.0
    turnover = (total_notional / 2.0) / init_cash if init_cash else 0.0
    # 成本压力：以策略日收益作毛收益代理，turnover 传 None（最坏情形每日全换，
    # 保守估计摩擦上限）。换手率本身只作报告数字单列。
    cs = _cs.stress(strat, None, _cs.DEFAULT_BRACKETS)

    return {
        "version": REAL_DATA_BRIDGE_VERSION,
        "run_id": run_id,
        "benchmark_note": "代理基准=hs300_components 等权组合日收益（非官方指数，须明示）",
        "attribution": ba,
        "cost_stress": {
            "turnover": turnover,
            "total_notional": total_notional,
            "breakeven_round_trip_frac": cs.get("breakeven_round_trip_frac"),
            "brackets": [(b[0], b[1]) for b in _cs.DEFAULT_BRACKETS],
        },
        "n_trades": len(trades),
        "note": "第一批：benchmark_attrib 拆 alpha/beta；cost_stress 算成本吃多少",
    }


# ---------------------------------------------------------------------------
# 第二批诊断：oos_diagnostics + survivor_bias + oos_length_gate
# ---------------------------------------------------------------------------
def _load_pit(db_path: str) -> List[Dict]:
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
                          "codes": [str(c) for c in codes]})
    snaps.sort(key=lambda x: x["effective_date"])
    return snaps


def _signal_arrays(db_path: str,
                   run_id: Optional[str] = None) -> Tuple[List[List[float]], List[List[float]]]:
    """从 signal_row 抽因子矩阵：每日一列 [score...] 与 [pct_chg...]，按交易日对齐。"""
    from collections import defaultdict
    con = _connect(db_path)
    try:
        if run_id:
            rows = con.execute(
                "SELECT trade_date, score, pct_chg FROM signal_row "
                "WHERE run_id=? ORDER BY trade_date", (run_id,)).fetchall()
        else:
            rows = con.execute(
                "SELECT trade_date, score, pct_chg FROM signal_row "
                "ORDER BY trade_date").fetchall()
    finally:
        con.close()
    tmp: Dict[str, List] = defaultdict(list)
    for d, s, p in rows:
        try:
            sv = float(s) if s is not None else float("nan")
        except (TypeError, ValueError):
            sv = float("nan")
        try:
            pv = float(p) if p is not None else float("nan")
        except (TypeError, ValueError):
            pv = float("nan")
        tmp[d].append((sv, pv))
    fs, fr = [], []
    for d in sorted(tmp.keys()):
        pair = tmp[d]
        fs.append([x[0] for x in pair])
        fr.append([x[1] for x in pair])
    return fs, fr


def _build_universe_and_returns(
        db_path: str,
        pit_snapshots: List[Dict]) -> Tuple[set, Dict[str, float], List[str]]:
    """current_universe = 实际评估域（signal_row 出现的 code）；
    code_returns = 各 code 在窗口内（signal_quote）区间收益；eval_days = signal_row 交易日。"""
    con = _connect(db_path)
    try:
        cur = set(str(r[0]) for r in con.execute(
            "SELECT DISTINCT code FROM signal_row").fetchall())
        days = [r[0] for r in con.execute(
            "SELECT DISTINCT trade_date FROM signal_row ORDER BY trade_date").fetchall()]
        # PIT 全码并集，保证被排除的（含退市）也有收益可比对
        pit_codes: set = set()
        for s in pit_snapshots:
            pit_codes.update(s["codes"])
        all_codes = pit_codes | cur
        d0, d1 = (days[0], days[-1]) if days else ("", "")
        code_ret: Dict[str, float] = {}
        for c in all_codes:
            rr = con.execute(
                "SELECT trade_date, close FROM signal_quote "
                "WHERE code=? AND trade_date>=? AND trade_date<=? "
                "ORDER BY trade_date", (c, d0, d1)).fetchall()
            rr = [r for r in rr if r[1] is not None]
            if len(rr) >= 2 and rr[0][1] not in (0, None):
                code_ret[c] = rr[-1][1] / rr[0][1] - 1.0
    finally:
        con.close()
    return cur, code_ret, days


def _oos_gate(db_path: str, run_id: Optional[str]) -> dict:
    """样本外长度闸：以 holdout_usage 登记窗口为口径，数落在其中的 simulation_daily 交易日。"""
    con = _connect(db_path)
    try:
        hold = con.execute(
            "SELECT MIN(start_date), MAX(end_date) FROM holdout_usage").fetchone()
        hs = hold[0] if hold and hold[0] else "2026-01-01"
        he = hold[1] if hold and hold[1] else None
        if run_id is None:
            r = con.execute(
                "SELECT run_id FROM simulation_run ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            run_id = r[0] if r else None
        if he:
            days = [r[0] for r in con.execute(
                "SELECT DISTINCT trade_date FROM simulation_daily "
                "WHERE run_id=? AND trade_date>=? AND trade_date<=?",
                (run_id, hs, he)).fetchall()]
        else:
            days = [r[0] for r in con.execute(
                "SELECT DISTINCT trade_date FROM simulation_daily WHERE run_id=?",
                (run_id,)).fetchall()]
    finally:
        con.close()
    if not he:
        he = days[-1] if days else hs
    td = len(days)
    return _og.evaluate(hs, he, td, min_oos_days=122, min_oos_months=6)


def diagnose_batch2(db_path: str, run_id: Optional[str] = None) -> dict:
    """对真库跑第二批三件法官：oos_diagnostics / survivor_bias / oos_length_gate。"""
    fs, fr = _signal_arrays(db_path, run_id)
    strat = strategy_daily_returns(db_path, run_id)
    oos = _od.diagnose(fs, fr, strat, n_splits=5, bucket_days=21,
                       n_perm=1000, n_trials=1, seed=20261101)
    pit = _load_pit(db_path)
    cur_univ, code_ret, eval_days = _build_universe_and_returns(db_path, pit)
    sb = _sb.diagnose(pit, cur_univ, code_ret, eval_days) if pit else {
        "version": "n/a", "coverage": {}, "bias": {}, "flags": [],
        "note": "无 pit_universe.json，无法量化时点/幸存者偏差"}
    og = _oos_gate(db_path, run_id)
    return {
        "version": REAL_DATA_BRIDGE_VERSION,
        "run_id": run_id,
        "oos_diagnostics": oos,
        "survivor_bias": sb,
        "oos_length_gate": og,
        "note": ("第二批：因子 OOS 效力衰减 / 时点池幸存者偏差 / 样本外长度闸。"
                 "因子序列取自 signal_row(score,pct_chg)，窗口 2026-09-30..2026-10-30 为短窗，"
                 "仅作方法学验证，非真样本外结论。"),
    }


# ---------------------------------------------------------------------------
# 第三批诊断：portfolio_diag + execution_wear
# ---------------------------------------------------------------------------
def _load_portfolio_holdings(db_path: str) -> Tuple[Optional[str], List[Dict]]:
    """取持仓最全的一张 plan（portfolio_holding 的 weight 可用；库无 industry/mkt_cap 字段）。"""
    con = _connect(db_path)
    try:
        plans = con.execute(
            "SELECT plan_id, COUNT(*) n FROM portfolio_holding "
            "GROUP BY plan_id ORDER BY n DESC LIMIT 1").fetchone()
        if not plans:
            return None, []
        plan_id = plans[0]
        rows = con.execute(
            "SELECT code, name, weight FROM portfolio_holding WHERE plan_id=?",
            (plan_id,)).fetchall()
    finally:
        con.close()
    holdings = [{"code": r[0], "name": r[1],
                 "weight": float(r[2]) if r[2] is not None else 0.0,
                 "industry": "未知(库无字段)", "mkt_cap": None}
                for r in rows]
    return plan_id, holdings


def diagnose_batch3(db_path: str, run_id: Optional[str] = None) -> dict:
    """对真库跑第三批两件法官：portfolio_diag / execution_wear。"""
    trades = trades_from_db(db_path, run_id)
    ew = _ew.aggregate(trades, slippage_bps=DEFAULT_SLIPPAGE_BPS, partial_rate=1.0)
    sweep = _ew.scenario_sweep(trades)
    plan_id, holdings = _load_portfolio_holdings(db_path)
    nav = strategy_daily_returns(db_path, run_id)
    pd = _pd.diagnose(holdings, nav, target_vol=0.20, drawdown_line=0.10,
                      small_cap_threshold=5e10) if holdings else {
        "industry": {}, "market_cap": {}, "vol_target": {},
        "drawdown_brake": {}, "flags": [], "note": "无 portfolio_holding 数据"}
    return {
        "version": REAL_DATA_BRIDGE_VERSION,
        "run_id": run_id,
        "execution_wear": {"aggregate": ew, "scenario_sweep": sweep,
                           "n_trades": len(trades)},
        "portfolio_diag": {"plan_id": plan_id, **pd},
        "note": ("第三批：组合敞口（行业/市值/波动_target/回撤闸）与执行磨损。"
                 "库无 industry/mkt_cap 字段，行业与流动性风险仅作占位披露，不可据此下结论。"),
    }


def diagnose_batch4(db_path: str, run_id: Optional[str] = None) -> dict:
    """第四批（末道）：参数口径治理登记账（param_governance）。

    只读投影 param_guard.specs() 的 12 个受控参数（绝不 import 改写核心），
    叠加系统明文声明的「不受控保守常量」（5bp 滑点 / 0.202% 往返摩擦 / 244 交易日 /
    留外起点），请 param_governance 生成可审计登记账。
    本批只登记事实、不下「确证违规」结论；若将来扫描到偏离默认的字面硬编码，
    仅标 need_review 供人工复核。run_id 不参与参数治理计算，仅作输出对齐。
    """
    from quant.core import param_guard as _pg_core  # 仅读 specs()，不改任何值

    controlled = [{
        "name": s.name,
        "zh": s.zh,
        "kind": s.kind,
        "writable": s.writable,
        "default": s.default,
        "source": ("config.yaml（apply_upgrade 可改）"
                   if s.writable else "代码常量/契约（改需代码变更）"),
    } for s in _pg_core.specs()]

    uncontrolled = [
        {"name": "DEFAULT_SLIPPAGE_BPS", "value": 5.0,
         "source": "cost_profile.py",
         "note": "滑点保守估计，未标定，不进 param_guard"},
        {"name": "ROUND_TRIP_FRAC", "value": 0.00202,
         "source": "cost_profile.py",
         "note": "往返成本冻结值（佣2.5+过户0.1+滑5）×2+印花5，/10000"},
        {"name": "TRADING_DAYS_PER_YEAR", "value": 244,
         "source": "metrics.py",
         "note": "A股年化交易日数惯例，冻结常量"},
        {"name": "HOLDOUT_START", "value": "2026-01-01",
         "source": "holdout_guard.py",
         "note": "留外区间起点，契约常量"},
    ]

    reg = _pg.diagnose(controlled, uncontrolled, hardcodes=None)
    return {
        "version": REAL_DATA_BRIDGE_VERSION,
        "run_id": run_id,
        "param_governance": reg,
        "note": ("第四批（末道）：参数口径治理登记账。只读投影 param_guard 12 受控参数 + "
                 "系统声明的不受控保守常量。本批只做口径登记，不判确证违规；"
                 "若将来扫描到偏离默认的字面硬编码，仅标 need_review 供人工复核。"),
    }


__all__ = [
    "REAL_DATA_BRIDGE_VERSION",
    "strategy_daily_returns",
    "trades_from_db",
    "proxy_benchmark_returns",
    "diagnose_batch1",
    "diagnose_batch2",
    "diagnose_batch3",
    "diagnose_batch4",
]
