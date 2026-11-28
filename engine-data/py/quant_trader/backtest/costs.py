# -*- coding: utf-8 -*-
"""费用/滑点/涨跌停模型（契约第 8 节，口径见 docs/strategy_contract.md）。

成本率公式（t 日开盘换仓，E_{t-1} 为上一日末权益）::

    traded     = |w_t - w_{t-1}| * E_{t-1}        # 换仓成交额
    sells      = max(0, w_{t-1} - w_t) * E_{t-1}  # 卖出成交额（印花税仅卖出）
    cost_frac_t = ( traded*(commission_rate + slippage_rate)
                    + sells*stamp_duty_rate
                    + (min_commission if traded>0 else 0) ) / E_{t-1}

涨跌停判定用价格比值 close[t]/close[t-1]-1（对 qfq 复权不变）：
bar t 涨停且 close==high 时买入不成交；跌停且 close==low 时卖出不成交。
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class CostsConfig:
    """费用/滑点/涨跌停配置（冻结值对象）。"""

    # 双边佣金（万 2.5）；过户费并入佣金，不单列（口径注释见契约第 8 节）
    commission_rate: float = 0.00025
    # 印花税：仅卖出收取，默认 0.0005 = 0.05%
    # （2023-08-28 起证券交易印花税由 0.1% 减半至 0.05% 后的口径）
    stamp_duty_rate: float = 0.0005
    # 滑点：双边，10bp
    slippage_rate: float = 0.001
    # 单笔最低佣金（元），仅当 traded>0 时计
    min_commission: float = 0.0
    # 是否启用涨跌停成交限制
    limit_enabled: bool = True
    # 主板默认 ±10%；ST(5%)/创业板/科创板(20%) 须显式配置，不静默假设
    limit_up_pct: float = 0.10
    limit_down_pct: float = 0.10

    def __post_init__(self) -> None:
        for name in ("commission_rate", "stamp_duty_rate", "slippage_rate", "min_commission"):
            v = getattr(self, name)
            if v < 0:
                raise ValueError(f"{name} 必须 >= 0，得到 {v}")
        for name in ("limit_up_pct", "limit_down_pct"):
            v = getattr(self, name)
            if not (0.0 < v < 1.0):
                raise ValueError(f"{name} 必须在 (0,1) 内，得到 {v}")
