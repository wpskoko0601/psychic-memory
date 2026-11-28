# -*- coding: utf-8 -*-
"""研究线 · 组合层暴露与波动诊断（portfolio-diag-0.1.0）。

为什么要有这一层
----------------
专业复盘指出组合层是系统最薄的一环：现有组合层有单票上限、总仓位上限、回撤减仓线，
但**没有行业/风格暴露约束**（等权分配，信号某期全挑同行业就裸押一个板块）也没有
**波动率目标**（波动大时不减仓、波动小时不满仓）。本模块不做"替您改决策"的事
（那是计划生成层，已冻结部分逻辑），只把现有持仓的暴露与波动**诊断**出来——
"裸押了没、波动超了没、刹车灵不灵"——纯函数、输入显式、不读库写库。

输入约定
--------
    holdings : 持仓明细列表，每项为 dict，至少含：
                 code    ：股票代码
                 weight  ：该票在组合中的权重（0~1，所有票之和应≈1）
                 industry：所属行业（字符串；缺则归 "未知"）
                 mkt_cap ：总市值（元；用于市值档分组，缺则归 None）
    nav_returns : 组合日收益序列（第 0 位为起点 NaN，同 metrics），用于波动/回撤诊断
    target_vol  : 目标年化波动（默认 0.20，即 20%）
    drawdown_line : 回撤减仓线（绝对值，如 0.10 表示 -10% 触发），默认 0.10

⚠️ 全模块纯函数：不读库、不写库、不联网、不用全局状态。
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

try:
    from quant.metrics import max_drawdown, sharpe_ratio
except ImportError:
    import os as _os
    import sys as _sys
    _SRC = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    if _SRC not in _sys.path:
        _sys.path.insert(0, _SRC)
    from quant.metrics import max_drawdown, sharpe_ratio

PORTFOLIO_DIAG_VERSION = "portfolio-diag-0.1.0"
TRADING_DAYS_PER_YEAR = 244


def _as_floats(values: Sequence) -> List[float]:
    out: List[float] = []
    for v in values or ():
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            out.append(float("nan"))
    return out


# ---------------------------------------------------------------------------
# ① 行业暴露
# ---------------------------------------------------------------------------
def industry_exposure(holdings: Sequence[Dict]) -> dict:
    """逐行业汇总权重，返回集中度诊断。

    输出：每行业权重、行业数、最大行业占比、是否疑似裸押（最大行业占比 > 0.5）。
    权重之和不为 1 时归一化后再算（如实标注 raw_sum）。
    """
    ind_w: Dict[str, float] = {}
    raw_sum = 0.0
    for h in holdings:
        w = float(h.get("weight") or 0.0)
        ind = str(h.get("industry") or "未知")
        ind_w[ind] = ind_w.get(ind, 0.0) + w
        raw_sum += w
    if raw_sum <= 0:
        return {"industry_weights": {}, "n_industries": 0, "max_industry_weight": 0.0,
                "raw_sum": 0.0, "concentrated": False,
                "note": "持仓权重全为 0，无法诊断行业暴露"}
    # 归一化
    norm = {k: v / raw_sum for k, v in ind_w.items()}
    n_ind = len(norm)
    max_ind = max(norm.values()) if norm else 0.0
    return {
        "industry_weights": dict(sorted(norm.items(), key=lambda x: -x[1])),
        "n_industries": n_ind,
        "max_industry_weight": max_ind,
        "raw_sum": raw_sum,
        "concentrated": max_ind > 0.5,
        "note": "max_industry_weight>0.5 视为疑似裸押单一板块",
    }


# ---------------------------------------------------------------------------
# ② 市值暴露
# ---------------------------------------------------------------------------
def market_cap_exposure(holdings: Sequence[Dict],
                        small_cap_threshold: float = 5e10) -> dict:
    """按市值分组（小盘 < small_cap_threshold，默认 500 亿），看小票占比。

    小票流动性差、冲击成本高，占比过高 = 容量/流动性风险。缺市值数据的票单列"未知"。
    """
    groups: Dict[str, float] = {"小盘": 0.0, "大盘": 0.0, "未知": 0.0}
    raw_sum = 0.0
    for h in holdings:
        w = float(h.get("weight") or 0.0)
        raw_sum += w
        mv = h.get("mkt_cap")
        try:
            mvf = float(mv) if mv is not None else None
        except (TypeError, ValueError):
            mvf = None
        if mvf is None:
            groups["未知"] += w
        elif mvf < small_cap_threshold:
            groups["小盘"] += w
        else:
            groups["大盘"] += w
    if raw_sum <= 0:
        return {"groups": groups, "small_cap_weight": 0.0, "raw_sum": 0.0,
                "liquidity_risk": False, "note": "权重全 0，无法诊断"}
    norm = {k: v / raw_sum for k, v in groups.items()}
    return {
        "groups": norm,
        "small_cap_weight": norm.get("小盘", 0.0),
        "raw_sum": raw_sum,
        "liquidity_risk": norm.get("小盘", 0.0) > 0.4,
        "note": "small_cap_weight>0.4 视为流动性/容量风险偏高",
    }


# ---------------------------------------------------------------------------
# ③ 波动率目标偏离
# ---------------------------------------------------------------------------
def vol_target_deviation(nav_returns: Sequence[float],
                         target_vol: float = 0.20) -> dict:
    """算组合实际年化波动，与目标波动比对，给出"该减仓/加仓"的提示。

    实际波动 = std(日收益, ddof=1) × sqrt(244)。偏离 = 实际/目标 - 1。
    """
    rs = _as_floats(nav_returns)
    valid = [r for r in rs if not math.isnan(r)]
    if len(valid) < 2:
        return {"realized_vol": None, "target_vol": target_vol, "deviation": None,
                "action": "样本不足", "note": "有效日收益 < 2，无法算波动"}
    mean = sum(valid) / len(valid)
    var = sum((r - mean) ** 2 for r in valid) / (len(valid) - 1)
    daily_std = math.sqrt(var)
    ann_vol = daily_std * math.sqrt(TRADING_DAYS_PER_YEAR)
    dev = (ann_vol / target_vol - 1.0) if target_vol > 0 else None
    if dev is None:
        action = "目标波动为 0，无意义"
    elif dev > 0.2:
        action = "波动超目标 >20%%，建议减仓/降杠杆"
    elif dev < -0.2:
        action = "波动低于目标 >20%%，可适度加仓"
    else:
        action = "波动在目标 ±20%% 内，维持"
    return {
        "realized_vol": ann_vol,
        "target_vol": target_vol,
        "deviation": dev,
        "action": action,
        "note": "偏离 = 实际/目标 − 1",
    }


# ---------------------------------------------------------------------------
# ④ 回撤刹车灵敏度
# ---------------------------------------------------------------------------
def drawdown_brake_sensitivity(nav_returns: Sequence[float],
                               drawdown_line: float = 0.10) -> dict:
    """回放净值，标出"最大回撤发生在哪、减仓线是否及时触发"。

    给定回撤减仓线 drawdown_line（绝对值），逐日算回撤，记录：
        max_dd    : 期间最大回撤（绝对值）
        breach_day: 回撤首次跌破减仓线的日序（None 表示从未触发）
        peak_to_trough: 从净值高点跌到最低点的回撤
    若最大回撤远超减仓线且从未触发 breach，说明减仓线定得太松（刹车不灵）。
    """
    rs = _as_floats(nav_returns)
    # 重建净值
    eq = 1.0
    eq_curve: List[float] = [eq]
    peak = 1.0
    max_dd = 0.0
    breach_day: Optional[int] = None
    dd_at_breach = None
    for i, r in enumerate(rs):
        if math.isnan(r):
            eq_curve.append(eq)
            continue
        eq = eq * (1.0 + r)
        eq_curve.append(eq)
        peak = max(peak, eq)
        dd = (peak - eq) / peak if peak > 0 else 0.0
        max_dd = max(max_dd, dd)
        if breach_day is None and dd >= drawdown_line:
            breach_day = i
            dd_at_breach = dd
    return {
        "max_drawdown": max_dd,
        "drawdown_line": drawdown_line,
        "breach_day": breach_day,
        "dd_at_breach": dd_at_breach,
        "brake_ok": (breach_day is not None) or (max_dd < drawdown_line),
        "note": "brake_ok=False 表示最大回撤超线却从未触发减仓（刹车太松）",
    }


# ---------------------------------------------------------------------------
# 聚合诊断
# ---------------------------------------------------------------------------
def diagnose(holdings: Sequence[Dict],
             nav_returns: Sequence[float],
             target_vol: float = 0.20,
             drawdown_line: float = 0.10,
             small_cap_threshold: float = 5e10) -> dict:
    """一站式组合诊断。"""
    ind = industry_exposure(holdings)
    mcap = market_cap_exposure(holdings, small_cap_threshold=small_cap_threshold)
    vol = vol_target_deviation(nav_returns, target_vol=target_vol)
    brake = drawdown_brake_sensitivity(nav_returns, drawdown_line=drawdown_line)
    flags = []
    if ind.get("concentrated"):
        flags.append("行业裸押：最大行业占比 %.0f%%" % (ind["max_industry_weight"] * 100))
    if mcap.get("liquidity_risk"):
        flags.append("流动性风险：小盘占比 %.0f%%" % (mcap["small_cap_weight"] * 100))
    if vol.get("deviation") is not None and vol["deviation"] > 0.2:
        flags.append("波动超标 %.0f%%（超目标）" % (vol["deviation"] * 100))
    if not brake.get("brake_ok", True):
        flags.append("刹车不灵：最大回撤 %.0f%% 超线却未触发减仓"
                     % (brake["max_drawdown"] * 100))
    return {
        "version": PORTFOLIO_DIAG_VERSION,
        "industry": ind,
        "market_cap": mcap,
        "vol_target": vol,
        "drawdown_brake": brake,
        "flags": flags,
    }


__all__ = [
    "PORTFOLIO_DIAG_VERSION",
    "industry_exposure",
    "market_cap_exposure",
    "vol_target_deviation",
    "drawdown_brake_sensitivity",
    "diagnose",
]
