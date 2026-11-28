# -*- coding: utf-8 -*-
"""v1.1 内置横截面因子（契约第 3.3 节）。

统一方向：值越大 = 越优。
- 动量类（12-1 / 6-1 / 短期反转）：直接取收益/取负收益；
- 低波动 / 低回撤：对「波动/回撤幅度」取负，波动回撤越小因子值越大（越接近 0）；
- 流动性：过去 N 日成交额均值，越大越优。

无未来函数：全部用 pandas 的 shift / rolling（仅回看历史窗口）实现，
f_t 只依赖 history 中 date <= t 的 bar。
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .base import Factor


def _close_series(history: pd.DataFrame) -> pd.Series:
    """从标准 OHLCV 帧中取出按日期升序的 close 序列（纯函数，内部排序）。"""
    s = history[["date", "close"]].copy()
    s["date"] = pd.to_datetime(s["date"])
    s = s.sort_values("date").dropna(subset=["close"]).set_index("date")["close"]
    return s


def _amount_series(history: pd.DataFrame) -> pd.Series:
    s = history[["date", "amount"]].copy()
    s["date"] = pd.to_datetime(s["date"])
    s = s.sort_values("date").dropna(subset=["amount"]).set_index("date")["amount"]
    return s


# --------------------------------------------------------------------------- 动量 12-1
class Momentum12M1(Factor):
    """动量 12-1：过去 252 个交易日收益率，剔除最近 20 日。

    公式：f_t = close[t-20] / close[t-252] - 1
    方向：正向（过去一年扣掉最近一个月的涨跌幅，越大越优）。
    warmup = 253：t=252（0 基）时才同时拥有 t-20=232 与 t-252=0 两根 bar。
    """

    name = "momentum_12_1"

    def warmup(self) -> int:
        return 253

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = close.shift(20) / close.shift(252) - 1.0
        f.name = self.name
        return f

    def description(self) -> str:
        return ("动量 12-1（正向）：f_t = close[t-20]/close[t-252] - 1；"
                "过去 252 个交易日收益，剔除最近 20 日；warmup=253。")


# --------------------------------------------------------------------------- 动量 6-1
class Momentum6M1(Factor):
    """动量 6-1：过去 126 个交易日收益率，剔除最近 20 日。

    公式：f_t = close[t-20] / close[t-126] - 1
    warmup = 127。
    """

    name = "momentum_6_1"

    def warmup(self) -> int:
        return 127

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = close.shift(20) / close.shift(126) - 1.0
        f.name = self.name
        return f

    def description(self) -> str:
        return ("动量 6-1（正向）：f_t = close[t-20]/close[t-126] - 1；"
                "过去 126 个交易日收益，剔除最近 20 日；warmup=127。")


# --------------------------------------------------------------------------- 短期反转
class ShortTermReversal(Factor):
    """短期反转：最近 5 个交易日收益率取负（涨多了未来倾向回落）。

    公式：f_t = -(close[t] / close[t-5] - 1)
    方向：取负后，最近跌得多的因子值更大（越优）。
    warmup = 6：t=5 时才有 close[t-5]。
    """

    name = "reversal_5d"

    def warmup(self) -> int:
        return 6

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = -(close / close.shift(5) - 1.0)
        f.name = self.name
        return f

    def description(self) -> str:
        return ("短期反转（反向）：f_t = -(close[t]/close[t-5] - 1)；"
                "最近 5 日收益取负，短期超跌得分高；warmup=6。")


# --------------------------------------------------------------------------- 低波动
class LowVolatility60D(Factor):
    """低波动：过去 60 个交易日日收益率标准差取负。

    口径：r_i = close[i]/close[i-1] - 1；f_t = -std(r_{t-59..t})（样本标准差 ddof=1）。
    方向：取负后，波动越小因子值越大（越接近 0）。
    warmup = 61：60 个日收益需要 61 根 close 才能算出。
    """

    name = "low_vol_60d"

    def warmup(self) -> int:
        return 61

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        ret = close.pct_change()
        f = -ret.rolling(60).std(ddof=1)
        f.name = self.name
        return f

    def description(self) -> str:
        return ("低波动（反向）：f_t = -std(日收益_{t-59..t})，"
                "日收益=close 日 pct_change，窗口 60 日，样本标准差 ddof=1；"
                "波动越小因子值越大；warmup=61。")


# --------------------------------------------------------------------------- 低回撤
class LowDrawdown120D(Factor):
    """低回撤：过去 120 个交易日（含当日共 121 根 close 窗口）滚动最大回撤取负。

    口径：窗口 W = close[t-120 .. t]（121 个价格，跨越 120 个日收益间隔）。
        running_peak = cummax(W)
        underwater_i = W_i / running_peak_i - 1   （<= 0）
        max_drawdown（正值幅度）= -min(underwater)
        f_t = max_drawdown 取负 = min(underwater)
    方向：回撤越浅（underwater 越接近 0），f_t 越大（越优）。
    warmup = 121：t=120 时窗口才首次凑齐 121 根 close。
    """

    name = "low_drawdown_120d"

    def warmup(self) -> int:
        return 121

    @staticmethod
    def _maxdd_negative(window: np.ndarray) -> float:
        """给定一段价格窗口，返回「最深处水下收益率」（负数），即最大回撤幅度取负。"""
        peak = np.maximum.accumulate(window)
        underwater = window / peak - 1.0
        return float(underwater.min())

    def compute(self, history: pd.DataFrame) -> pd.Series:
        close = _close_series(history)
        f = close.rolling(121).apply(self._maxdd_negative, raw=True)
        f.name = self.name
        return f

    def description(self) -> str:
        return ("低回撤（反向）：窗口 close[t-120..t]（121 根价格/120 日间隔）内，"
                "f_t = min(close_i / cummax(close)_i - 1)，即最大回撤幅度取负；"
                "回撤越浅 f_t 越接近 0、越大；warmup=121。")


# --------------------------------------------------------------------------- 流动性
class Liquidity20D(Factor):
    """流动性：过去 20 个交易日成交额（amount）均值。

    公式：f_t = mean(amount[t-19 .. t])
    方向：正向，成交额越大流动性越好。
    warmup = 20：t=19 时窗口凑齐 20 个 amount。
    """

    name = "liquidity_20d"

    def warmup(self) -> int:
        return 20

    def compute(self, history: pd.DataFrame) -> pd.Series:
        amount = _amount_series(history)
        f = amount.rolling(20).mean()
        f.name = self.name
        return f

    def description(self) -> str:
        return ("流动性（正向）：f_t = mean(amount[t-19..t])，"
                "过去 20 个交易日成交额均值；warmup=20。")


# --------------------------------------------------------------------------- 出厂清单
def default_factors() -> list[Factor]:
    """返回 v1.1 默认 6 因子实例列表（顺序即默认等权合成顺序）。

    价值因子本期不纳入：乐咕乐咕无个股级 PE/PB 历史序列接口，
    数据缺口 = 缺「个股 × 日期」估值面板，如实不编造。
    """
    return [
        Momentum12M1(),
        Momentum6M1(),
        ShortTermReversal(),
        LowVolatility60D(),
        LowDrawdown120D(),
        Liquidity20D(),
    ]
