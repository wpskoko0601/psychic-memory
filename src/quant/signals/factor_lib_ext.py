# -*- coding: utf-8 -*-
"""跨仓因子收编：研究线 6 冻结 + 3 扩展因子（v1.0，任务卡 101 活1）。

【这是什么】
研究线 `quant_trader/factors/builtin.py` 的 6 个冻结因子（`default_factors()` 契约）
与 `builtin_ext.py` 的 3 个研究层扩展因子，原样搬进引擎因子体系，
统一成 `FactorSpec`，成为**跨仓唯一的因子总表**来源。

【三条硬约束】
1. **不碰打分集**：这 9 个 spec 只进 `EXTERNAL_FACTORS`，**不** `register()`，
   `factor_lib.all_factors()` 仍然只有引擎自己的 4 个。
   否则信号层会突然多算 9 列、综合分口径当场变掉（等于偷偷改策略）。
2. **公式逐字对齐**：`formula` 字段照抄研究线文档串，`compute()` 在 Bar 窗口上
   逐位复现同一算式；`verify_factor_catalog.py` 会用合成 K 线做「两仓同值」比对，
   漂了就红。
3. **方向沿用研究线的「值越大=越优」**，与引擎原生 4 因子（动量/均线位置取小更优）
   方向相反。总表里两套方向都标出来，不许混着解释。

【as-of】
`compute()` 只从 window 尾巴往前数，window 由 `factor_lib.slice_as_of()` 切好；
本文件不自己取数、不读库、不联网。
"""

from __future__ import annotations

import math

from .factor_lib import FactorSpec, TRADING_DAYS_PER_YEAR

__all__ = ["EXTERNAL_FACTORS", "external_factor", "external_names"]

# 研究线出处（只读引用，不 import 研究线：引擎要能独立跑）
# ⚠️ 一律写**仓内相对路径**：因子总表是要出仓的产物，写成 D:\QuantTrader\...
#    会把本机目录结构带出去（红线 R07），102 的红线门禁一上线就抓到了这一条。
SRC_BUILTIN = "quant_trader/factors/builtin.py"
SRC_EXT = "quant_trader/factors/builtin_ext.py"


def _closes(window):
    return [b.close for b in window]


def _c_momentum_12_1(window, p):
    """close[t-20] / close[t-252] - 1"""
    if len(window) < 253:
        return None
    c = _closes(window)
    base = c[-253]
    if not base:
        return None
    return c[-21] / base - 1.0


def _c_momentum_6_1(window, p):
    """close[t-20] / close[t-126] - 1"""
    if len(window) < 127:
        return None
    c = _closes(window)
    base = c[-127]
    if not base:
        return None
    return c[-21] / base - 1.0


def _c_reversal_5d(window, p):
    """-(close[t]/close[t-5] - 1)"""
    if len(window) < 6:
        return None
    c = _closes(window)
    base = c[-6]
    if not base:
        return None
    return -(c[-1] / base - 1.0)


def _c_low_vol_60d(window, p):
    """-std(日收益, 60, ddof=1)"""
    if len(window) < 61:
        return None
    c = _closes(window)
    rets = []
    for i in range(len(c) - 60, len(c)):
        prev = c[i - 1]
        if not prev:
            return None
        rets.append(c[i] / prev - 1.0)
    n = len(rets)
    mean = sum(rets) / n
    var = sum((r - mean) ** 2 for r in rets) / (n - 1)
    return -math.sqrt(var)


def _c_low_drawdown_120d(window, p):
    """min(close_i / cummax_i - 1)，窗口 121 根"""
    if len(window) < 121:
        return None
    c = _closes(window)[-121:]
    peak = c[0]
    worst = 0.0
    for v in c:
        if v > peak:
            peak = v
        if peak:
            u = v / peak - 1.0
            if u < worst:
                worst = u
    return worst


def _c_liquidity_20d(window, p):
    """mean(amount, 20)"""
    if len(window) < 20:
        return None
    amts = [b.amount for b in window[-20:]]
    if any(a is None for a in amts):
        return None
    return sum(amts) / 20.0


def _c_illiq_amihud_20d(window, p):
    """mean(|r_i| / amount_i * 1e6, 20)，amount 为 0 的当日剔除"""
    if len(window) < 21:
        return None
    vals = []
    for i in range(len(window) - 20, len(window)):
        prev = window[i - 1].close
        cur = window[i].close
        amt = window[i].amount
        if not prev or not amt:
            continue                      # 与研究线 replace(0, nan) + rolling.mean 一致
        vals.append(abs(cur / prev - 1.0) / amt * 1e6)
    if not vals:
        return None
    return sum(vals) / float(len(vals))


def _c_trend_50_200(window, p):
    """SMA50 / SMA200 - 1"""
    if len(window) < 200:
        return None
    c = _closes(window)
    sma50 = sum(c[-50:]) / 50.0
    sma200 = sum(c[-200:]) / 200.0
    if not sma200:
        return None
    return sma50 / sma200 - 1.0


def _c_rel52_high_252(window, p):
    """close / rolling_max(close, 252) - 1"""
    if len(window) < 252:
        return None
    c = _closes(window)[-252:]
    hi = max(c)
    if not hi:
        return None
    return c[-1] / hi - 1.0


EXTERNAL_FACTORS = (
    # ── 研究线 6 冻结因子（default_factors() 契约，签名与算式原样） ──────────
    FactorSpec(
        name="momentum_12_1", label="动量 12-1", weight=0.0, higher_is_better=True,
        min_bars=253, unit="ratio", column=None,
        describe="研究线冻结因子①：f_t = close[t-20]/close[t-252] - 1；过去 252 交易日收益剔除最近 20 日；值越大越优",
        params={}, config_map={}, compute=_c_momentum_12_1,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="Momentum12M1",
        formula="close.shift(20)/close.shift(252)-1", in_score=False, warmup=253),
    FactorSpec(
        name="momentum_6_1", label="动量 6-1", weight=0.0, higher_is_better=True,
        min_bars=127, unit="ratio", column=None,
        describe="研究线冻结因子②：f_t = close[t-20]/close[t-126] - 1；过去 126 交易日收益剔除最近 20 日；值越大越优",
        params={}, config_map={}, compute=_c_momentum_6_1,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="Momentum6M1",
        formula="close.shift(20)/close.shift(126)-1", in_score=False, warmup=127),
    FactorSpec(
        name="reversal_5d", label="短期反转", weight=0.0, higher_is_better=True,
        min_bars=6, unit="ratio", column=None,
        describe="研究线冻结因子③：f_t = -(close[t]/close[t-5]-1)；最近 5 日超跌得分高；值越大越优",
        params={}, config_map={}, compute=_c_reversal_5d,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="ShortTermReversal",
        formula="-(close/close.shift(5)-1)", in_score=False, warmup=6),
    FactorSpec(
        name="low_vol_60d", label="低波动 60D", weight=0.0, higher_is_better=True,
        min_bars=61, unit="ratio", column=None,
        describe="研究线冻结因子④：f_t = -std(日收益, 60, ddof=1)；波动越小值越大（越接近 0）",
        params={}, config_map={}, compute=_c_low_vol_60d,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="LowVolatility60D",
        formula="-ret.rolling(60).std(ddof=1)", in_score=False, warmup=61),
    FactorSpec(
        name="low_drawdown_120d", label="低回撤 120D", weight=0.0, higher_is_better=True,
        min_bars=121, unit="ratio", column=None,
        describe="研究线冻结因子⑤：窗口 121 根内 f_t = min(close_i/cummax_i-1)，最大回撤幅度取负；回撤越浅越大",
        params={}, config_map={}, compute=_c_low_drawdown_120d,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="LowDrawdown120D",
        formula="close.rolling(121).apply(min(w/cummax(w)-1))", in_score=False, warmup=121),
    FactorSpec(
        name="liquidity_20d", label="流动性 20D", weight=0.0, higher_is_better=True,
        min_bars=20, unit="ratio", column=None,
        describe="研究线冻结因子⑥：f_t = mean(amount[t-19..t])；成交额越大流动性越好",
        params={}, config_map={}, compute=_c_liquidity_20d,
        source="研究线", source_path=SRC_BUILTIN, source_symbol="Liquidity20D",
        formula="amount.rolling(20).mean()", in_score=False, warmup=20),
    # ── 研究线 3 扩展（builtin_ext.py，研究层加法，不进 6 因子审计集） ───────
    FactorSpec(
        name="illiq_amihud_20d", label="Amihud 非流动性", weight=0.0, higher_is_better=True,
        min_bars=21, unit="ratio", column=None,
        describe="研究线扩展⑦：f_t = mean(|r_i|/amount_i×1e6, 20)；单位成交额价格冲击越大长期溢价越高",
        params={}, config_map={}, compute=_c_illiq_amihud_20d,
        source="研究线", source_path=SRC_EXT, source_symbol="AmihudIlliquidity20D",
        formula="(close.pct_change().abs()/amount*1e6).rolling(20).mean()", in_score=False, warmup=21),
    FactorSpec(
        name="trend_50_200", label="趋势区制", weight=0.0, higher_is_better=True,
        min_bars=200, unit="ratio", column=None,
        describe="研究线扩展⑧：f_t = SMA50/SMA200 - 1；50 日均价高于 200 日越多趋势越强",
        params={}, config_map={}, compute=_c_trend_50_200,
        source="研究线", source_path=SRC_EXT, source_symbol="TrendRegime50200",
        formula="rolling(50).mean()/rolling(200).mean()-1", in_score=False, warmup=200),
    FactorSpec(
        name="rel52_high_252", label="52周高点相对强度", weight=0.0, higher_is_better=True,
        min_bars=252, unit="ratio", column=None,
        describe="研究线扩展⑨：f_t = close/rolling_max(close,252) - 1 ∈[-1,0]；越贴近 52 周高点越强",
        params={}, config_map={}, compute=_c_rel52_high_252,
        source="研究线", source_path=SRC_EXT, source_symbol="RelStrength52wHigh",
        formula="close/rolling(252).max()-1", in_score=False, warmup=252),
)

_BY_NAME = {s.name: s for s in EXTERNAL_FACTORS}


def external_names():
    return tuple(s.name for s in EXTERNAL_FACTORS)


def external_factor(name: str) -> FactorSpec:
    try:
        return _BY_NAME[name]
    except KeyError:
        raise KeyError("没有这个外部因子：%s" % name)
