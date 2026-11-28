# -*- coding: utf-8 -*-
"""回测引擎（契约第 6/8/10 节）。

执行模型（逐 bar，T 收盘信号 → T+1 仓位生效）：
    - w_0 = 0：首根 bar 无前收，视为空仓，无成本；daily_returns[0] = NaN。
    - t>=1：决策只用 data.iloc[:t]（<= T 的数据）；len(history) < warmup() 时目标=0。
    - Signal.target_position=None 表示保持上一仓位（持有）；数值 clamp 到 [0,1]。
    - 涨跌停（limit_enabled=True）：涨停(close[t]/close[t-1]-1 >= up-1e-3 且 close==high)
      时买入不成交；跌停(ratio <= -(down-1e-3) 且 close==low) 时卖出不成交；
      未成交 → w_t = w_{t-1}、无成本、unfilled_orders+1。
    - R_t = w_t * r_t - cost_frac_t，r_t = close[t]/close[t-1]-1；E_t = E_{t-1}*(1+R_t)。
    - 基准 = 买入持有（w 恒 1，无成本）。
    - 确定性：全程无随机数，同一输入两次运行全部输出逐位一致。

本模块只 import quant_trader.strategy.base 的类型做类型标注，不含任何策略逻辑。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

import numpy as np
import pandas as pd

from quant_trader.backtest.costs import CostsConfig
from quant_trader.backtest.metrics import compute_metrics
from quant_trader.strategy.base import Strategy

REQUIRED_COLUMNS = ("date", "open", "high", "low", "close", "volume", "amount")
_EPS = 1e-3  # 涨跌停判定容差（比例方向）


@dataclass
class BacktestConfig:
    initial_capital: float = 1_000_000.0
    costs: CostsConfig = field(default_factory=CostsConfig)

    def __post_init__(self) -> None:
        if self.costs is None:
            self.costs = CostsConfig()


@dataclass
class BacktestResult:
    data: pd.DataFrame
    equity: pd.Series            # Series，index=date，日末权益 E_t（E_0=initial_capital）
    weights: pd.Series           # 当日生效仓位 w_t（w_0=0）
    daily_returns: pd.Series      # R_t，首根为 NaN
    benchmark_equity: pd.Series
    benchmark_returns: pd.Series
    trades: pd.DataFrame         # date, prev_weight, new_weight, cost_frac, unfilled, reason
    metrics: dict
    benchmark_metrics: dict
    config: BacktestConfig


def _validate(data: pd.DataFrame) -> pd.DataFrame:
    for col in REQUIRED_COLUMNS:
        if col not in data.columns:
            raise ValueError(f"回测数据缺少必需列: {col}")
    if len(data) == 0:
        raise ValueError("回测数据为空")
    d = data.reset_index(drop=True)
    dates = pd.to_datetime(d["date"])
    if not bool(dates.is_monotonic_increasing):
        raise ValueError("回测数据 date 必须按升序排列")
    for col in ("open", "high", "low", "close"):
        if bool(d[col].isna().any()):
            raise ValueError(f"回测数据 {col} 列存在 NaN")
    d["date"] = dates
    return d


def run_backtest(strategy: Strategy, data: pd.DataFrame,
                 cfg: Optional[BacktestConfig] = None) -> BacktestResult:
    cfg = cfg or BacktestConfig()
    c0 = cfg.costs
    d = _validate(data)

    closes = d["close"].to_numpy(dtype=float)
    highs = d["high"].to_numpy(dtype=float)
    lows = d["low"].to_numpy(dtype=float)
    n = len(d)
    idx = pd.DatetimeIndex(pd.to_datetime(d["date"]))
    warmup = strategy.warmup()

    E = float(cfg.initial_capital)
    prev_w = 0.0  # w_0 = 0（首根无前收，空仓无成本）

    weights = np.zeros(n, dtype=float)          # weights[0] = w_0 = 0
    equity = np.empty(n, dtype=float)
    equity[0] = E
    daily_ret = np.full(n, np.nan, dtype=float)

    bench_equity = np.empty(n, dtype=float)
    bench_equity[0] = E
    bench_ret = np.full(n, np.nan, dtype=float)

    trades = []
    unfilled_orders = 0
    total_cost = 0.0
    trade_count = 0

    for t in range(1, n):
        r = closes[t] / closes[t - 1] - 1.0

        # 基准：买入持有，无成本
        bench_equity[t] = bench_equity[t - 1] * (1.0 + r)
        bench_ret[t] = r

        # 决策：仅用 data.iloc[:t]（<= T 的 bar）
        if t < warmup:
            target = 0.0
            clamped_reason = ""
        else:
            sig = strategy.generate_signal(d.iloc[:t])
            if sig.target_position is None:
                target = prev_w  # None = 保持上一仓位
                clamped_reason = ""
            else:
                raw = float(sig.target_position)
                clamped_reason = ""
                if raw < 0.0:
                    target = 0.0
                    clamped_reason = f"clamp: raw {raw} < 0 -> 0"
                elif raw > 1.0:
                    target = 1.0
                    clamped_reason = f"clamp: raw {raw} > 1 -> 1"
                else:
                    target = raw

        # 涨跌停成交限制
        blocked = False
        if c0.limit_enabled:
            is_limit_up = (r >= c0.limit_up_pct - _EPS) and (closes[t] == highs[t])
            is_limit_down = (r <= -(c0.limit_down_pct - _EPS)) and (closes[t] == lows[t])
            if is_limit_up and target > prev_w:
                blocked = True
                block_reason = "limit up: buy rejected"
            elif is_limit_down and target < prev_w:
                blocked = True
                block_reason = "limit down: sell rejected"

        if blocked:
            w_t = prev_w
            cost = 0.0
            cost_frac = 0.0
            unfilled_orders += 1
            trades.append({
                "date": idx[t], "prev_weight": prev_w, "new_weight": w_t,
                "cost_frac": 0.0, "unfilled": True, "reason": block_reason,
            })
        else:
            w_t = target
            delta = w_t - prev_w
            traded_amt = abs(delta) * E
            sells_amt = max(0.0, -delta) * E
            # 契约第 8 节公式；min_commission 仅 traded>0 时计
            cost = (traded_amt * (c0.commission_rate + c0.slippage_rate)
                    + sells_amt * c0.stamp_duty_rate
                    + (c0.min_commission if traded_amt > 0 else 0.0))
            cost_frac = cost / E if E != 0.0 else 0.0
            if traded_amt > 0.0:
                trade_count += 1
                trades.append({
                    "date": idx[t], "prev_weight": prev_w, "new_weight": w_t,
                    "cost_frac": cost_frac, "unfilled": False, "reason": clamped_reason,
                })

        R_t = w_t * r - cost_frac
        E = E * (1.0 + R_t)

        weights[t] = w_t
        equity[t] = E
        daily_ret[t] = R_t
        total_cost += cost
        prev_w = w_t

    weights_s = pd.Series(weights, index=idx, name="weight")
    equity_s = pd.Series(equity, index=idx, name="equity")
    ret_s = pd.Series(daily_ret, index=idx, name="daily_return")
    bench_w = pd.Series(np.ones(n, dtype=float), index=idx)
    bench_eq_s = pd.Series(bench_equity, index=idx, name="benchmark_equity")
    bench_ret_s = pd.Series(bench_ret, index=idx, name="benchmark_return")
    trades_df = pd.DataFrame(trades, columns=["date", "prev_weight", "new_weight",
                                             "cost_frac", "unfilled", "reason"])

    metrics = compute_metrics(ret_s, weights_s)
    metrics.update({
        "data_range": (idx[0], idx[-1]),
        "total_cost": total_cost,
        "total_cost_frac": total_cost / float(cfg.initial_capital),
        "unfilled_orders": unfilled_orders,
        "final_position": float(weights[-1]),
        "trade_count": trade_count,
    })
    bench_metrics = compute_metrics(bench_ret_s, bench_w)

    return BacktestResult(
        data=d, equity=equity_s, weights=weights_s, daily_returns=ret_s,
        benchmark_equity=bench_eq_s, benchmark_returns=bench_ret_s,
        trades=trades_df, metrics=metrics, benchmark_metrics=bench_metrics, config=cfg,
    )
