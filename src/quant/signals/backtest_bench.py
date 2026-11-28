# -*- coding: utf-8 -*-
"""基准对比：池化组合 vs 同期沪深300（2026-10-24 甲方要求补齐）。

【为什么必须有它】
    甲方原话：「没有基准，+2.24% 本身不能下结论——同期沪深300 若涨 15%，
    这就是跑输 13 个点；若跌 10%，这才是能看。没有超额，这张卡就不该叫
    「观察」，该叫「摆数字」。」
    之前那版判决只有「新方向 vs 旧方向」，两个都是本策略的变体，
    没有外部参照 —— 那样只能说"比旧口径好"，不能说"这套策略行不行"。

【口径铁律：基准必须与组合同口径，否则超额是假的】
    组合口径：每个信号日 T 入选 top_n 只，自 T+1 开盘建仓、持 hold_days 个
    交易日按收盘价结算，仓位 = 在仓票数 ÷ (top_n × hold_days)，净值从空仓建满、
    区间末尾清空。→ 组合的日收益序列是 w_t × 等权日收益。

    基准口径：**同期指数买入持有**（首日开盘买入、末日收盘卖出），
    并按**组合的仓位曲线 w_t** 缩放 —— 即基准也承担同样的资金占用节奏。
    为什么不用裸指数收益：组合中途是空仓起步/末尾清仓的，若基准全程满仓，
    超额里就混进了"空仓期白赚的现金拖累"这种口径差，不是策略差异。
    基准乘上同一条 w_t 之后，两者承担完全一样的资金占用，超额才可比。

    指数取数用 qs.fetch_index_bars（与 factor_lib 的 regime 判定同一套真实源）；
    取不到就**如实报"基准缺失"**，绝不拿别的指数或旧值顶替。

【超额怎么算】
    超额 = 组合总收益 − 基准总收益（**绝对差，不是比值**）
    比值口径在基准为负时会翻符号（组合 +2% / 基准 −10% ⇒ 比值 0.8，看着像亏 20%，
    实际是跑赢 12 个点），所以用绝对差，并同时给出基准自身的总收益让读者自己判断。

    超额同样要过独立复算（metrics_check.verify_series）：基准净值也是一条序列，
    用同一套纯 math 重写算一遍，避免"自己算自己"。
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence

from quant import metrics as mt
from quant.core import metrics_check as mcheck
from quant.signals import quote_source as qs

# 基准指数：沪深300（甲方点名）。不用上证指数 —— 标的池是 HS300 成分，
# 对沪深300才是同类基准；上证指数是另一个池子的平均。
BENCH_CODE = "sh000300"
BENCH_NAME = "沪深300"


def _bar_close(b) -> float:
    try:
        return float(b.close)
    except (TypeError, ValueError, AttributeError):
        return float("nan")


def _bar_date(b) -> str:
    return str(getattr(b, "date", "") or "")


def fetch_bench_bars(start: str, end: str) -> List:
    """取沪深300 日线 [start, end]。取不到返回 []。

    ⚠ fetch_index_bars 是按 end_date 往回推 history_days 的，取回来会**多出区间之前**的
    一大段（实测：区间 2 个月 → 取回 104 根，最早到 5 个月前）。多取不影响结果
    （build_bench_daily 按交易日对齐，只用区间内的），但白拉数据、白占内存。
    这里把多出来的部分裁掉，只留 [start, end] 区间内的根。
    """
    import datetime as dt
    try:
        d0 = dt.date.fromisoformat(str(start)[:10])
        d1 = dt.date.fromisoformat(str(end)[:10])
        days = max(30, (d1 - d0).days + 30)
    except (TypeError, ValueError):
        days = 400
    try:
        bars = qs.fetch_index_bars(BENCH_CODE, str(end)[:10],
                                    history_days=days, name=BENCH_NAME)
    except Exception:                                   # noqa: BLE001
        return []
    lo, hi = str(start)[:10], str(end)[:10]
    return [b for b in bars if lo <= _bar_date(b) <= hi]


def build_bench_daily(days: Sequence[str], bench_bars: Sequence,
                       weights: Sequence[Optional[float]]) -> List[Dict]:
    """把指数日线转成与组合**同结构**的每日净值行。

    返回 [{trade_date, equity, weight, daily_return}, ...]，
    首行是起点（净值 1、daily_return=None），与 build_portfolio_daily 的形状一致
    ⇒ 两条序列可以直接喂给 mt.compute_all / mcheck.verify_series 逐项比。

    ★ 首行必须是起点行（不是"第一天就算收益"）—— 组合的 build_portfolio_daily
      第一行是「起点：组合空仓，净值 1、daily_return=None」，收益从**第二天**才开始记。
      基准若首行就算 open→close，两条序列就错开一天，超额会出现一个虚假的跳空。
      所以这里严格照抄组合的结构：首行起点，之后每天 close→close。

    口径：日收益 = 指数 close→close；仓位直接用组合的 w_t（资金占用节奏完全一致）。
    """
    if not days or not bench_bars:
        return []
    by_date = {}
    for b in bench_bars:
        d = _bar_date(b)
        if d:
            by_date[d] = b
    rows: List[Dict] = []
    equity = 1.0
    prev_close = None
    for i, d in enumerate(days):
        b = by_date.get(d)
        w = weights[i] if i < len(weights) else None
        w = float(w) if w is not None else None
        if i == 0:
            # 起点行：与组合同构 —— 空仓、净值 1、当日无收益。
            rows.append({"trade_date": d, "equity": 1.0, "weight": w,
                         "daily_return": None, "note": "起点：基准空仓，净值 1"})
            if b is not None:
                prev_close = _bar_close(b)
            continue
        if b is None:
            # 指数这天没数据（停市/取数缺口）→ 当日收益记 0 并在 note 标出来，
            # 不擅自编一个收益。
            idx_r = 0.0
            note = "基准缺该交易日数据（按 0 收益处理）"
        else:
            c = _bar_close(b)
            idx_r = (c / prev_close - 1.0) if prev_close else 0.0
            prev_close = c
            note = ""
        # ★ 乘同一条仓位曲线 w_t：组合的 daily_return 已经含仓位缩放
        #   （R_t = Σr_i /(top_n×hold_days) = w_t × 等权收益），
        #   基准不缩放的话，两者承担的资金占用节奏不同 ⇒ 超额里混着口径差，不是策略差异。
        dr = (w if w is not None else 0.0) * idx_r
        equity *= (1.0 + dr)
        rows.append({"trade_date": d, "equity": equity, "weight": w,
                     "daily_return": dr, "note": note})
    return rows


def compare_benchmark(dailies: Sequence[Dict], bench_bars: Sequence) -> Dict:
    """算基准与超额。dailies 是组合的每日行（含 weight / daily_return）。

    返回 {ok, benchTotalReturn, benchAnnualReturn, benchMaxDrawdown, benchSharpe,
          benchWinRateDaily, excessTotalReturn, benchEquity, rows, note, check}

    ★ 两个基准数，别混：
      · benchTotalReturn  = **同口径**基准收益（指数收益 × 组合仓位曲线 w_t）
        —— 用它算超额，因为它和组合承担完全一样的资金占用节奏。
      · benchIndexReturn  = **裸指数涨幅**（同期沪深300 首日开盘买入、末日收盘卖出，
        不受仓位曲线影响）—— 读者看到的是"沪深300 这段涨/跌了多少"。
      两者可能差很多（组合中途空仓/末尾清空，基准全程满仓），报告里必须同时给，
      只给一个都会误导。
    """
    out: Dict = {
        "ok": False, "benchCode": BENCH_CODE, "benchName": BENCH_NAME,
        "benchTotalReturn": None, "benchAnnualReturn": None,
        "benchMaxDrawdown": None, "benchSharpe": None, "benchWinRateDaily": None,
        "excessTotalReturn": None, "benchIndexReturn": None,
        "rows": [], "note": "",
    }
    if not dailies:
        out["note"] = "组合无每日序列，无法算基准"
        return out
    if not bench_bars:
        out["note"] = ("基准缺失：沪深300（%s）日线取不到，不拿别的指数顶替 —— "
                       "没有基准时只报组合绝对数，不给超额" % BENCH_CODE)
        return out
    weights = [d.get("weight") for d in dailies]
    days = [d.get("trade_date") for d in dailies]
    brows = build_bench_daily(days, bench_bars, weights)
    if not brows:
        out["note"] = "基准序列构造失败"
        return out
    rets = [r["daily_return"] for r in brows if r["daily_return"] is not None]
    if not rets:
        out["note"] = "基准无有效日收益"
        return out
    bres = mt.compute_all(rets, weights)
    bcheck = mcheck.verify_series(rets, weights, bres, label="pool-bench")
    out.update({
        "ok": True,
        "benchTotalReturn": bres.get("total_return"),
        "benchAnnualReturn": bres.get("annual_return"),
        "benchMaxDrawdown": bres.get("max_drawdown"),
        "benchSharpe": bres.get("sharpe"),
        "benchWinRateDaily": bres.get("win_rate_daily"),
        "benchEquity": brows[-1]["equity"],
        "rows": brows,
        "check": bcheck,
        "note": ("基准=同期沪深300买入持有，按组合同一条仓位曲线 w_t 缩放"
                 "（资金占用节奏一致，超额才可比）"),
    })
    # 超额 = 组合总收益 − 同口径基准总收益（绝对差；基准为负时比值口径会翻符号）
    c_tr = None
    try:
        c_tr = float(dailies[-1]["equity"]) - 1.0
    except (KeyError, TypeError, ValueError, IndexError):
        c_tr = None
    b_tr = out.get("benchTotalReturn")
    if c_tr is not None and b_tr is not None:
        out["excessTotalReturn"] = c_tr - float(b_tr)
    # 裸指数涨幅：区间首日开盘买入、末日收盘卖出（不受仓位曲线影响）
    out["benchIndexReturn"] = _index_buy_hold(bench_bars, days)
    return out


def _index_buy_hold(bench_bars: Sequence, days: Sequence) -> Optional[float]:
    """裸指数买入持有收益：区间首根 open 买入、末根 close 卖出。"""
    if not bench_bars or not days:
        return None
    by_date = {_bar_date(b): b for b in bench_bars}
    lo, hi = str(days[0]), str(days[-1])
    first = by_date.get(lo)
    last = by_date.get(hi)
    if first is None or last is None:
        # 首/末缺（停市等）→ 取区间内实际最早/最晚的一根
        inside = [b for b in bench_bars if lo <= _bar_date(b) <= hi]
        if not inside:
            return None
        first, last = inside[0], inside[-1]
    try:
        o = float(getattr(first, "open", 0) or 0)
        c = float(last.close)
        if not o or o <= 0:
            return None
        return c / o - 1.0
    except (TypeError, ValueError, AttributeError):
        return None
