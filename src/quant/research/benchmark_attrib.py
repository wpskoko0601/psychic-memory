# -*- coding: utf-8 -*-
"""研究线 · 基准归因与 alpha/beta 拆解（benchmark-attrib-0.1.0）。

为什么要有这一层
----------------
专业复盘第六道软肋：基准与归因。系统已有 alpha 判决（含 beta 剥离、随机零假设）、
TRIAL-LEDGER（多重比较），但**没有一处把「总收益 = beta×市场 + alpha + 残余」干净拆出来**，
也没算信息比率 / 跟踪误差。于是「赚的是真本事还是搭牛市顺风车」说不清。
本模块按 CAPM 回归把策略日收益拆成 beta（市场暴露）与 alpha（超额真本事），并算
跟踪误差 / 信息比率 / 超额收益，给出「alpha 是否显著为正」的结论。

输入约定
--------
    strat_returns : 策略日收益序列（第 0 位 NaN，同 metrics 约定）
    bench_returns : 基准日收益序列（与 strat 等长对齐；沪深300 等）
    无风险利率 rf 年化，默认 0（A股近似；要精确传 0.02 之类）

⚠️ 全模块纯函数：不读库、不写库、不联网、不用全局状态。
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence

try:
    from quant.metrics import TRADING_DAYS_PER_YEAR, sharpe_ratio, annualized_return
except ImportError:
    import os as _os
    import sys as _sys
    _SRC = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    if _SRC not in _sys.path:
        _sys.path.insert(0, _SRC)
    from quant.metrics import TRADING_DAYS_PER_YEAR, sharpe_ratio, annualized_return

BENCHMARK_ATTRIB_VERSION = "benchmark-attrib-0.1.0"


def _paired(strat: Sequence[float], bench: Sequence[float]):
    """对齐两序列，返回有效 (s, b) 对（剔除任一侧 NaN）。"""
    out = []
    for s, b in zip(strat, bench):
        try:
            sf = float(s)
            bf = float(b)
        except (TypeError, ValueError):
            continue
        if math.isnan(sf) or math.isnan(bf):
            continue
        out.append((sf, bf))
    return out


def _mean(xs: List[float]) -> float:
    return sum(xs) / len(xs) if xs else 0.0


def _std(xs: List[float], mean: float) -> float:
    if len(xs) < 2:
        return 0.0
    return math.sqrt(sum((x - mean) ** 2 for x in xs) / (len(xs) - 1))


def capm(strat_returns: Sequence[float],
         bench_returns: Sequence[float]) -> dict:
    """CAPM 回归：strat = alpha + beta × bench + e。最小二乘求 beta/alpha（日频）。

    返回 beta、alpha_ann（年化 alpha）、残差 std、R²、样本数。alpha 为正=真本事。
    """
    pairs = _paired(strat_returns, bench_returns)
    n = len(pairs)
    if n < 3:
        return {"beta": None, "alpha_ann": None, "resid_std": None, "r2": None,
                "n": n, "note": "有效样本 < 3，无法回归"}
    s = [p[0] for p in pairs]
    b = [p[1] for p in pairs]
    ms, mb = _mean(s), _mean(b)
    sxx = sum((x - mb) ** 2 for x in b)
    sxy = sum((x - mb) * (y - ms) for x, y in zip(b, s))
    beta = sxy / sxx if sxx > 0 else 0.0
    alpha_daily = ms - beta * mb
    # 残差与 R²
    resid = [(y - (alpha_daily + beta * x)) for x, y in zip(b, s)]
    resid_std = _std(resid, 0.0)
    sst = sum((y - ms) ** 2 for y in s)
    ssr = sum(r ** 2 for r in resid)
    r2 = (1.0 - ssr / sst) if sst > 0 else 0.0
    alpha_ann = alpha_daily * TRADING_DAYS_PER_YEAR
    return {"beta": beta, "alpha_ann": alpha_ann, "resid_std": resid_std,
            "r2": r2, "n": n,
            "note": "alpha_ann>0 为真本事；beta 高=搭大盘顺风车"}


def attribution(strat_returns: Sequence[float],
                bench_returns: Sequence[float],
                rf_annual: float = 0.0) -> dict:
    """完整归因：beta/alpha + 跟踪误差 + 信息比率 + 超额收益。

    跟踪误差 = std(strat - bench) × sqrt(244)
    信息比率 = 年化超额 / 跟踪误差（>0.5 算有信息含量）
    超额收益 = 年化(strat) − 年化(bench)
    """
    pairs = _paired(strat_returns, bench_returns)
    n = len(pairs)
    if n < 2:
        return {"beta": None, "alpha_ann": None, "tracking_error": None,
                "information_ratio": None, "excess_return": None,
                "n": n, "note": "有效样本 < 2，无法归因"}
    s = [p[0] for p in pairs]
    b = [p[1] for p in pairs]
    c = capm(strat_returns, bench_returns)
    # 跟踪误差
    diff = [x - y for x, y in zip(s, b)]
    te_daily = _std(diff, _mean(diff))
    te_ann = te_daily * math.sqrt(TRADING_DAYS_PER_YEAR)
    # 超额
    excess_daily = _mean(diff)
    excess_ann = excess_daily * TRADING_DAYS_PER_YEAR
    ir = (excess_ann / te_ann) if te_ann and te_ann > 0 else None
    rf_daily = float(rf_annual) / TRADING_DAYS_PER_YEAR
    # 信息比率也可用（超额日收益 − rf）/ 跟踪误差日
    ir_daily = ((excess_daily - rf_daily) / te_daily) if te_daily > 0 else None
    ir_ann = ir_daily * math.sqrt(TRADING_DAYS_PER_YEAR) if ir_daily is not None else None
    return {
        "beta": c["beta"],
        "alpha_ann": c["alpha_ann"],
        "r2": c["r2"],
        "resid_std": c["resid_std"],
        "tracking_error": te_ann,
        "excess_return": excess_ann,
        "information_ratio": ir_ann if ir_ann is not None else ir,
        "n": n,
        "note": "IR>0.5 有信息含量；alpha_ann>0 且显著=真本事，否则多靠 beta",
    }


def diagnose(strat_returns: Sequence[float],
             bench_returns: Sequence[float],
             rf_annual: float = 0.0) -> dict:
    """聚合诊断 + 结论 flag。"""
    a = attribution(strat_returns, bench_returns, rf_annual=rf_annual)
    flags = []
    if a.get("beta") is not None and a["beta"] > 1.2:
        flags.append("高 beta=%.2f：策略显著放大市场波动，顺风时更猛、逆风时更惨"
                     % a["beta"])
    if a.get("information_ratio") is not None and a["information_ratio"] <= 0.5:
        flags.append("信息比率 %.2f≤0.5：超额收益薄、不具稳定信息含量"
                     % a["information_ratio"])
    if a.get("alpha_ann") is not None and a["alpha_ann"] <= 0:
        flags.append("alpha 年化 %.2f%%≤0：赚的几乎全是 beta，无真本事"
                     % (a["alpha_ann"] * 100))
    return {
        "version": BENCHMARK_ATTRIB_VERSION,
        "attribution": a,
        "flags": flags,
        "verdict": ("真有 alpha" if (a.get("alpha_ann") or 0) > 0
                    and (a.get("information_ratio") or 0) > 0.5
                    else "多半靠 beta（顺风车）"),
    }


__all__ = [
    "BENCHMARK_ATTRIB_VERSION",
    "capm",
    "attribution",
    "diagnose",
]
