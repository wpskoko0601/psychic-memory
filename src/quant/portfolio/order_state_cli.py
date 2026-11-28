# -*- coding: utf-8 -*-
"""订单状态机 · 命令行入口（qs.py order-state-selfcheck）。第二批。

本层只有一个子命令：跑自检。
状态机是**守卫**不是业务命令，没有「手工推进订单状态」这种入口 ——
订单状态只应该由真实业务动作（成交 / 撤单 / 拒单）驱动，
留一个人工改状态的命令行，等于给红线开了一道后门。
"""

from __future__ import annotations

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)


def cmd_order_state_selfcheck(args) -> int:
    """qs.py order-state-selfcheck —— 跑本层自检（同 verify_order_state.py）。"""
    from verify_order_state import main as vos_main
    return vos_main([])


def cmd_regime_check(args) -> int:
    """qs.py regime-check —— 情绪档位参数表机器校验（任务卡 103 活3，三处同数探针）。"""
    from verify_regime_budget import main as vrb_main
    return vrb_main()
