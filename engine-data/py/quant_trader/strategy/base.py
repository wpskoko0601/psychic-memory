# -*- coding: utf-8 -*-
"""策略接口契约（冻结 v1）：策略输入「截至时点 T 的历史行情」，输出「T+1 的目标仓位」。

回测引擎只消费本契约，禁止在回测内部硬编码策略逻辑。
口径与约定详见 docs/strategy_contract.md（契约文档，冻结）。
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Optional

import pandas as pd


@dataclass(frozen=True)
class Signal:
    """策略输出：T+1 的目标仓位。

    target_position:
        0 = 空仓，1 = 满仓，[0, 1] 内任意值为部分仓位（A 股多头场景，禁止做空）；
        None = 保持上一仓位不变（"持有"语义，由回测引擎解释）。
    decision_date: 决策时点 T（策略实际使用的最后一根 bar 的日期）。
    reason: 人类可读原因，仅用于报告/日志。
    """
    target_position: Optional[float] = None
    decision_date: Optional[pd.Timestamp] = None
    reason: str = ""


class Strategy(ABC):
    """策略抽象基类（契约 v1，冻结）。任何策略必须实现 generate_signal 与 warmup。"""

    name: str = "base"

    @abstractmethod
    def generate_signal(self, history: pd.DataFrame) -> Signal:
        """生成 T+1 的目标仓位。

        参数 history: 截至决策时点 T 的历史日线，列固定为
            date / open / high / low / close / volume / amount，
            按 date 升序，只含 date <= T 的 bar（无任何未来信息）。
            date 为 Timestamp（可能为 datetime64[ms]/[s]/[ns]，比较统一用 pd.Timestamp）。

        返回: Signal。

        硬性约束（无未来函数）:
            - 必须是 history 的纯函数：同一 history 两次调用结果完全一致；
              不得有隐藏状态；不得因"之前调用过更长 history"而改变结果。
            - 不得读取 history 之外或之后的任何数据。
            - 当 len(history) < warmup() 时必须抛 ValueError
              （回测引擎保证不会在这种长度下调用本方法）。
        """

    @abstractmethod
    def warmup(self) -> int:
        """生成有效信号所需的最少 bar 数。

        len(history) < warmup 时，引擎不调用 generate_signal，目标仓位视为 0（空仓）。
        """
