# -*- coding: utf-8 -*-
"""策略层（迁入子集，2026-10-22 任务卡 110）。

只留 `base`（Signal / Strategy 抽象）。原包的 `registry` 与 `builtin`（三个内置策略）
本仓不用：引擎只认「外部传进来的 Strategy 子类」，canonical 自己造 `WeightStrategy`。
"""
from .base import Signal, Strategy

__all__ = ["Signal", "Strategy"]
