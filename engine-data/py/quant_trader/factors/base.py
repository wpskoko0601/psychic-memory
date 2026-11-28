# -*- coding: utf-8 -*-
"""因子抽象基类与面板计算工具。

设计约束（契约第 3 节，硬性）：
- f_t 只使用 history 中 date <= t 的 bar（含 t 收盘），是 history 的纯函数；
  同一输入两次计算逐位一致；不得读取面板外数据。
- 因子统一方向：值越大 = 越优。动量/流动性为正向；波动率、最大回撤取负。
"""
from __future__ import annotations

from abc import ABC, abstractmethod

import pandas as pd


class Factor(ABC):
    """横截面因子抽象基类。

    子类必须提供：
        name        : 因子唯一标识（英文短名，用于列名/权重配置）
        warmup()    : 所需最少 bar 数（达到该 bar 数后首个因子值非 NaN）
        compute()   : 输入单标的 OHLCV（标准列 date/open/high/low/close/volume/amount），
                      输出 index=date 升序的 pd.Series，值=该时点因子值
        description(): 中文口径说明（含公式与参数），可复算依据
    """

    name: str = "base"

    @abstractmethod
    def warmup(self) -> int:
        """返回计算该因子所需的最少 bar 数。"""

    @abstractmethod
    def compute(self, history: pd.DataFrame) -> pd.Series:
        """计算单标的因子时间序列，纯函数、无未来函数。"""

    @abstractmethod
    def description(self) -> str:
        """中文口径说明（含公式、窗口、方向约定）。"""

    # 便于调试/日志
    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return f"<Factor {self.name} warmup={self.warmup()}>"


def compute_panel(factor: Factor, panel: dict[str, pd.DataFrame]) -> pd.DataFrame:
    """对整个面板逐标的计算因子，合并为 date × symbol 的二维表。

    参数：
        factor: 因子实例
        panel : {symbol: OHLCV DataFrame}，每个 DataFrame 须含 date/close 等标准列

    返回：
        DataFrame，index = 全部交易日并集（升序），columns = symbols（按 panel 键序），
        值 = 因子值，缺失（标的当日未上市/未达 warmup）为 NaN。

    说明：纯函数——同一 panel 两次调用逐位一致。
    """
    series: dict[str, pd.Series] = {}
    for sym, df in panel.items():
        s = factor.compute(df)
        s.name = sym
        series[sym] = s
    if not series:
        return pd.DataFrame()
    out = pd.concat(series, axis=1)
    out.index.name = "date"
    return out.sort_index()
