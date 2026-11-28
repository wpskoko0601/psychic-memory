# -*- coding: utf-8 -*-
"""研究线 · 交易成本压力测试（cost-stress-0.1.0）。

为什么要有这一层
----------------
专业复盘指出：系统"设计段 +2.27pp、实盘 -5.82%"，差额一大半是**成本模型太糙吞的**——
研究线旧回测用冻结的 0.16%，比真实执行口径 0.202% 轻约 26%；而滑点 5bp、印花税
都是"未标定、仅供量级参考"。系统纪律要求"模型冻结、改数字必须走 param_guard 唯一入口"，
所以本模块**不改动任何默认参数**，只做一件事：

    把同一份策略收益流，按一组成本档位（含真实口径与更狠的冲击成本）重算净收益，
    一次性摊开"摩擦吃多少，策略才由盈转亏"——即成本敏感性压力测试。

这样既不破冻结纪律，又把"回测吃没吃够真实摩擦"这个问题**用量**回答给人和审计报告。

输入约定
--------
    gross_returns : 策略**毛收益**日序列（未扣任何成本），第 0 位为起点 NaN（同 metrics）。
    turnover      : 日换手率序列（与 gross_returns 等长；t>=1 为当日换仓比例 0~1）。
                    没有则按"每日全换"（top_n 单票等权、持有数日的高频策略最坏情形）。
    notional_per_trade : 单笔名义额（元），用于把"按笔最低佣金"折算成费率档；
                         不给则只按百分比口径（与执行层一致、不含最低佣金）。

⚠️ 全模块纯函数：不读库、不写库、不联网、不用全局状态。
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

try:
    from quant.metrics import sharpe_ratio, total_return, max_drawdown
except ImportError:
    import os as _os
    import sys as _sys
    _SRC = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    if _SRC not in _sys.path:
        _sys.path.insert(0, _SRC)
    from quant.metrics import sharpe_ratio, total_return, max_drawdown

COST_STRESS_VERSION = "cost-stress-0.1.0"

# 成本档位（往返费率，含已收口的真实口径 + 更狠的冲击情景）。
# 每个档位 = (label, round_trip_frac)。frac 是"每完整买卖一轮扣的比例"。
# 0.16% 是研究线冻结档；0.202% 是执行层真实口径；其后叠加冲击成本。
DEFAULT_BRACKETS: List[Tuple[str, float]] = [
    ("研究线冻结0.16%", 0.0016),
    ("执行真实0.202%", 0.00202),
    ("+冲击10bp", 0.00302),
    ("+冲击20bp", 0.00402),
    ("+冲击40bp", 0.00602),
]


def _as_floats(values: Sequence) -> List[float]:
    out: List[float] = []
    for v in values or ():
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            out.append(float("nan"))
    return out


def _net_return(gross_returns: Sequence[float],
                turnover: Sequence[float],
                round_trip_frac: float) -> List[float]:
    """把毛收益按日换手扣成本，得净收益日序列。

    cost_t = turnover[t] × round_trip_frac（当日换多少比例，就按多少比例扣往返费）。
    第 0 位起点保持 NaN。
    """
    g = _as_floats(gross_returns)
    to = _as_floats(turnover)
    out: List[float] = []
    for t in range(len(g)):
        if t == 0:
            out.append(float("nan"))
            continue
        gt = g[t]
        if math.isnan(gt):
            out.append(float("nan"))
            continue
        tt = to[t] if t < len(to) else 1.0
        if math.isnan(tt):
            tt = 1.0
        out.append(gt - tt * round_trip_frac)
    return out


def stress(gross_returns: Sequence[float],
           turnover: Optional[Sequence[float]] = None,
           brackets: Optional[Sequence[Tuple[str, float]]] = None) -> dict:
    """对一组成本档位分别算净收益/总收益/夏普/回撤，摊开成本敏感性。

    返回：每档的明细 + breakeven 估计（策略在哪档由盈转亏、临界往返费率）。
    turnover 缺省按每日全换（最坏情形）。
    """
    g = _as_floats(gross_returns)
    if turnover is None:
        turnover = [float("nan")] + [1.0] * (len(g) - 1)  # 起点 NaN，其后全换
    brackets = list(brackets) if brackets else list(DEFAULT_BRACKETS)

    rows = []
    for label, frac in brackets:
        net = _net_return(g, turnover, frac)
        tr = total_return(net)
        sr = sharpe_ratio(net)
        mdd = max_drawdown(net)
        rows.append({
            "label": label,
            "round_trip_frac": frac,
            "total_return": tr,
            "sharpe": sr,
            "max_drawdown": mdd,
            "profitable": (tr is not None and not math.isnan(tr) and tr > 0),
        })
    # breakeven：找"最后一档仍盈利"与"第一档转亏"之间的临界往返费率
    # 用线性插值在相邻两档间估算（盈利→亏损边界）。
    last_profit_frac = None
    first_loss_frac = None
    for r in rows:
        if r["profitable"]:
            last_profit_frac = r["round_trip_frac"]
        else:
            if first_loss_frac is None:
                first_loss_frac = r["round_trip_frac"]
            break
    breakeven = None
    if last_profit_frac is not None and first_loss_frac is not None:
        # 在 (last_profit, first_loss) 之间插值找 total_return=0 的 frac
        # 简单线性：用两档 total_return 反推
        p_row = next(r for r in rows if r["round_trip_frac"] == last_profit_frac)
        l_row = next(r for r in rows if r["round_trip_frac"] == first_loss_frac)
        tr_p = p_row["total_return"] or 0.0
        tr_l = l_row["total_return"] or 0.0
        if tr_l != tr_p:
            breakeven = last_profit_frac + (0.0 - tr_p) * (first_loss_frac - last_profit_frac) / (tr_l - tr_p)
    elif last_profit_frac is None:
        # 所有档都亏损：策略在任何成本下都赚不到，临界点无意义 → None（不假装 0）
        breakeven = None
    return {
        "version": COST_STRESS_VERSION,
        "n_brackets": len(rows),
        "brackets": rows,
        "breakeven_round_trip_frac": breakeven,
        "note": "breakeven=策略由盈转亏的临界往返费率；越接近真实口径0.202%越危险",
    }


__all__ = [
    "COST_STRESS_VERSION",
    "DEFAULT_BRACKETS",
    "stress",
]
