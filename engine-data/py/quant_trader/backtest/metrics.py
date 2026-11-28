# -*- coding: utf-8 -*-
"""权威口径绩效指标（契约第 7 节）。所有公式逐条注释，便于复核。

约定：
    TRADING_DAYS_PER_YEAR = 244  （A 股年交易日约 242~244，取 244 为统一口径）

输入：
    daily_returns : Series，R_t（当日策略收益），首根 bar 为 NaN（无前收）。
    weights       : Series，w_t（当日生效仓位），w_0 = 0（首根空仓）。
"""
from __future__ import annotations

import math

import numpy as np
import pandas as pd

# A 股年交易日约 242~244，取 244 为统一口径（契约第 7 节）
TRADING_DAYS_PER_YEAR: int = 244


def compute_metrics(daily_returns: pd.Series, weights: pd.Series) -> dict:
    """纯函数绩效计算。公式（R 为非 NaN 日收益序列，N = len(R)）：

    - 总收益      total_return = E[-1]/E[0] - 1，E 由 R 累计（E[0]=1）推导。
    - 年化收益    annual_return = (1+total_return) ** (244/N) - 1（精确年化，非线性近似）。
    - 最大回撤    max_drawdown = max_t (1 - E_t / max_{s<=t} E_s)，报告为正数。
    - 夏普        sharpe = mean(R) / std(R, ddof=1) * sqrt(244)，无风险利率 RF=0。
                  std==0（或样本不足）时返回 NaN。
    - 胜率        win_rate = #{R_t > 0} / N（收益恰好为 0 记负，不计入胜）。
    - 总换手      turnover_total = Σ_t |w_t - w_{t-1}|（t=1..，w_0=0）。
    - 年化换手    turnover_annual = turnover_total * 244 / N。
    - n_days      N = 非 NaN 日收益数。
    """
    R = daily_returns.dropna()
    n = int(len(R))
    rets = np.asarray(R, dtype=float)

    # 权益曲线 E[0]=1，E_t = E_{t-1}*(1+R_t)
    eq = np.empty(n + 1, dtype=float)
    eq[0] = 1.0
    for i in range(n):
        eq[i + 1] = eq[i] * (1.0 + rets[i])

    total_return = float(eq[-1] / eq[0] - 1.0)

    if n > 0:
        annual_return = float((1.0 + total_return) ** (TRADING_DAYS_PER_YEAR / n) - 1.0)
        win_rate = float(np.sum(rets > 0) / n)
    else:
        annual_return = float("nan")
        win_rate = float("nan")

    # 最大回撤：max(1 - E / cummax(E))
    cummax = np.maximum.accumulate(eq)
    max_drawdown = float(np.max(1.0 - eq / cummax)) if n > 0 else float("nan")

    # 夏普：RF=0，std 用样本标准差 ddof=1
    if n > 1:
        sd = float(np.std(rets, ddof=1))
        if sd == 0.0:
            sharpe = float("nan")
        else:
            sharpe = float(np.mean(rets) / sd * math.sqrt(TRADING_DAYS_PER_YEAR))
    else:
        sharpe = float("nan")

    # 换手：w_0=0，Σ|Δw|
    w = np.asarray(weights, dtype=float)
    turnover_total = float(np.sum(np.abs(np.diff(w, prepend=0.0))))
    turnover_annual = float(turnover_total * TRADING_DAYS_PER_YEAR / n) if n > 0 else float("nan")

    return {
        "total_return": total_return,
        "annual_return": annual_return,
        "max_drawdown": max_drawdown,
        "sharpe": sharpe,
        "win_rate": win_rate,
        "turnover_total": turnover_total,
        "turnover_annual": turnover_annual,
        "n_days": n,
    }
