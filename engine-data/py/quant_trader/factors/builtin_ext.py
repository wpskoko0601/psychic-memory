# -*- coding: utf-8 -*-
"""v1.2 扩展价格因子（研究层加法，不进 default_factors 审计集合）。

与 builtin.py 同样约束：
- f_t 仅用 history 中 date<=t 的 bar（无未来函数，纯函数）；
- 方向统一「值越大 = 越优」。

本模块只提供 3 个**价格可算**、有文献依据、且与既有 6 因子不重复的新因子，
供因子研究（scripts/factor_research.py）走同一条设计段/留出段纪律检验。
**不修改 builtin.default_factors() 的 6 因子等权审计口径。**
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .base import Factor
from .builtin import _close_series, _amount_series, default_factors


class AmihudIlliquidity20D(Factor):
    """Amihud 非流动性（正向）：f_t = mean( |r_i| / amount_i * 1e6, i∈[t-19..t] )。

    非流动性溢价（Amihud 2002）：单位成交额价格冲击越大越不流动，长期收益越高。
    与 liquidity_20d（成交额水平）不同：这里是「单位成交额的波动」，衡量非流动度。
    warmup = 21：20 个日收益需要 21 根 close（amount 分母为 0 视为 NaN，剔除当日）。
    """
    name = "illiq_amihud_20d"

    def warmup(self) -> int:
        return 21

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        amount = _amount_series(history)
        amt = amount.reindex(close.index).fillna(0.0)
        r = close.pct_change().abs() / amt.replace(0.0, np.nan) * 1e6
        f = r.rolling(20).mean()
        f.name = self.name
        return f

    def description(self) -> str:
        return ("Amihud 非流动性（正向）：f_t = mean(|r_i|/amount_i × 1e6, 20 日窗口)；"
                "单位成交额波动越大越不流动、长期溢价越高；warmup=21。")


class TrendRegime50200(Factor):
    """趋势区制（正向）：f_t = SMA50 / SMA200 - 1。

    长周期牛熊区制：50 日均价高于 200 日均线越多，趋势越强。
    与 momentum_12_1（时点 12-1 动量值）不同：这是平滑的趋势区制/均线关系。
    warmup = 200：SMA200 需 200 根 close 才有效（首效在第 199 根=第 200 根 close）。
    """
    name = "trend_50_200"

    def warmup(self) -> int:
        return 200

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = close.rolling(50).mean() / close.rolling(200).mean() - 1.0
        f.name = self.name
        return f

    def description(self) -> str:
        return ("趋势区制（正向）：f_t = SMA50/SMA200 - 1；50 日均价高于 200 日越多趋势越强；warmup=200。")


class RelStrength52wHigh(Factor):
    """52 周高点相对强度（正向）：f_t = close_t / rolling_max(close, 252)_t - 1 ∈ [-1, 0]。

    越接近 0（贴近 52 周高点）相对强度越强；长期贴高的票跑赢（52-week-high 因子）。
    与动量不同：这里量的是「距高点有多近」，不是涨跌速率。
    warmup = 252：252 日滚动最大值需 252 根 close。
    """
    name = "rel52_high_252"

    def warmup(self) -> int:
        return 252

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = close / close.rolling(252).max() - 1.0
        f.name = self.name
        return f

    def description(self) -> str:
        return ("52 周高点相对强度（正向）：f_t = close/rolling_max(close,252) - 1 ∈ [-1,0]；"
                "越接近 0（贴 52 周高点）相对强度越强；warmup=252。")


def new_factors() -> list[Factor]:
    """研究层新增的 3 个价格因子（不进 default_factors，保持 6 因子审计口径不变）。"""
    return [AmihudIlliquidity20D(), TrendRegime50200(), RelStrength52wHigh()]


def all_factors() -> list[Factor]:
    """default_factors()（6）+ 新增 3 个 = 研究用全量 9 因子。"""
    return list(default_factors()) + new_factors()
