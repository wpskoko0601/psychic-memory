# -*- coding: utf-8 -*-
"""回测引擎公共 API（迁入子集，2026-10-22 任务卡 110）。

只暴露 canonical 回测真正在用的三件：costs / engine / metrics。
原包还导出了 `grid`（run_grid / split_oos）—— 网格工具本仓另有 `src/quant/backtest/grid.py`，
不需要第二份，故**未迁**；需要时从归档件按需再取，不许直接 import 归档 zip。
"""
from quant_trader.backtest.costs import CostsConfig
from quant_trader.backtest.engine import BacktestConfig, BacktestResult, run_backtest
from quant_trader.backtest.metrics import TRADING_DAYS_PER_YEAR, compute_metrics

__all__ = [
    "run_backtest",
    "BacktestConfig",
    "BacktestResult",
    "CostsConfig",
    "compute_metrics",
    "TRADING_DAYS_PER_YEAR",
]
