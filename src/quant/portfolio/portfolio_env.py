# -*- coding: utf-8 -*-
"""组合与风控层 · 环境与配置读取。

把「项目根在哪、数据库在哪、参数从哪读」收在一处，其余模块只调用这里的函数。
同时负责把「信号层目录 / 数据层目录 / src / 项目根」挂进 sys.path，
这样本层可以直接 import 信号层的 store / pipeline 与数据层的 trade_calendar。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent              # .../src/quant/portfolio
SRC_DIR = HERE.parents[1]                           # .../src
PROJECT_ROOT = HERE.parents[2]                      # 项目根目录
SIGNALS_DIR = SRC_DIR / "quant" / "signals"         # 信号层目录
DATA_DIR = SRC_DIR / "quant" / "data"               # 数据层目录


def ensure_paths() -> None:
    """让 import 找得到：本层、信号层、数据层、src、项目根。

    信号层模块是平铺模块名（import signal_store / signal_pipeline），
    数据层的 trade_calendar.py 也是平铺模块名，所以要把它们的目录都挂进 sys.path。
    """
    for p in (str(HERE), str(SIGNALS_DIR), str(DATA_DIR), str(SRC_DIR), str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


ensure_paths()

PORTFOLIO_VERSION = "portfolio-0.2.0"   # 0.2.0：持有到期轮出 + 按总资产/目标持仓数等权


SCHEMA_FILE = HERE / "portfolio_schema.sql"
DEFAULT_DB_REL = "data/quant_data.db"

# 默认风控参数（config.example.yaml 没写时用这些，全部可以覆盖）
DEFAULT_CASH_TOTAL = 200000.0        # 模拟资金（元），对应「运行.模拟资金」；2026-11-02 甲方统一 20 万（原 10 万）
DEFAULT_POSITION_CAP = 0.10          # 单票上限：单票目标市值 ≤ 资金 × 此比例
DEFAULT_TOTAL_POS_CAP = 0.80         # 总仓位上限：合计 ≤ 资金 × 此比例（留现金）
# ⚠ 下面两个手续费参数只是**下单估算**用的（算仓位数/下单金额时的预留），
#   **不是账户实际收费口径**。实际收费走 simulation_core 的硬编码常量
#   （2026-10-24 起 = 终端 recSettle：万2.5佣金+万0.1过户+5bp滑点，卖出加印花税0.05%，
#   往返 0.202%）。估算值低于实收费不构成透支：成交环节按**实际费用**做现金校验，
#   现金不够会当场拒单（见 simulation_core._replay 的买入分支）。
DEFAULT_FEE_RATE = 0.0003            # 买入手续费率估算（万3，仅估算）
DEFAULT_MIN_FEE = 5.0                # 单笔最低手续费（元，仅估算）
DEFAULT_DRAWDOWN_LINE = 0.08         # 回撤减仓线：组合回撤 ≤ -8% 触发减仓
DEFAULT_CUT_RATIO = 0.5              # 触发减仓时卖出持仓的一半
DEFAULT_CASH_RESERVE = 0.20          # 期望保留现金比例（与总仓位上限互补，用于对账差额）
DEFAULT_HOLD_DAYS = 10               # 纸面模拟的持有期（交易日）；与「信号.回测持有交易日」同源

SIDE_BUY = "buy"
SIDE_SELL = "sell"


def load_cfg(explicit: str | None = None) -> dict:
    """读项目配置；读不到返回空字典（本层没有配置文件也能跑，用默认值）。"""
    ensure_paths()
    try:
        from quant.core.config import load_config
        return load_config(explicit) if explicit else load_config()
    except Exception:
        return {}


def cget(cfg: dict, key: str, default):
    """按 "组合.总仓位上限" 这种写法取配置值；空字符串视同「没配」。"""
    try:
        from quant.core.config import get
        value = get(cfg, key, None)
    except Exception:
        value = None
    if value is None or value == "":
        return default
    return value


def cget_float(cfg: dict, key: str, default: float) -> float:
    try:
        return float(cget(cfg, key, default))
    except (TypeError, ValueError):
        return float(default)


def cget_int(cfg: dict, key: str, default: int) -> int:
    try:
        return int(float(cget(cfg, key, default)))
    except (TypeError, ValueError):
        return int(default)


def resolve_db(cfg: dict, override: str | None = None) -> str:
    if override:
        return os.path.abspath(override)
    try:
        from quant.core.config import resolve_path
        return str(resolve_path(cfg, "数据库.路径", DEFAULT_DB_REL))
    except Exception:
        return str(PROJECT_ROOT / DEFAULT_DB_REL)


def money(cfg: dict) -> float:
    """模拟资金规模（元）。优先读「运行.模拟资金」，这是组合层的资金来源。"""
    return float(cget_float(cfg, "运行.模拟资金", DEFAULT_CASH_TOTAL))


def position_cap(cfg: dict) -> float:
    """单票上限（占总资金比例）。优先读「运行.单票上限」。"""
    return float(cget_float(cfg, "运行.单票上限", DEFAULT_POSITION_CAP))


def total_position_cap(cfg: dict) -> float:
    """总仓位上限（占总资金比例）。"""
    return float(cget_float(cfg, "组合.总仓位上限", DEFAULT_TOTAL_POS_CAP))


def fee_rate(cfg: dict) -> float:
    return float(cget_float(cfg, "组合.手续费率", DEFAULT_FEE_RATE))


def min_fee(cfg: dict) -> float:
    return float(cget_float(cfg, "组合.最低手续费", DEFAULT_MIN_FEE))


def drawdown_line(cfg: dict) -> float:
    """回撤减仓线（正数，如 0.08 表示回撤超过 8% 触发减仓）。"""
    return float(cget_float(cfg, "组合.回撤减仓线", DEFAULT_DRAWDOWN_LINE))


def cut_ratio(cfg: dict) -> float:
    """触发减仓时卖出持仓的比例（0~1）。"""
    return float(cget_float(cfg, "组合.减仓比例", DEFAULT_CUT_RATIO))


def cash_reserve(cfg: dict) -> float:
    """期望保留的现金比例（与总仓位上限互补，用于对账差额检查）。"""
    return float(cget_float(cfg, "组合.现金比例", DEFAULT_CASH_RESERVE))


def hold_days(cfg: dict) -> int:
    """纸面模拟的持有期（交易日）。

    与回测读同一个配置键「信号.回测持有交易日」：回测和纸面必须是同一套
    持有期口径，否则「回测 10 日轮动、纸面只买不卖」这种断裂会再次发生。
    """
    return max(1, int(cget_int(cfg, "信号.回测持有交易日", DEFAULT_HOLD_DAYS)))



def params(cfg: dict) -> dict:
    """把全部风控参数收成一个 dict，方便算指纹（同参数才算同一份计划）。

    配置里给了「组合.情绪档位」时，预算三数（单票上限 / 总仓位上限 / 持仓只数）
    改由 data/regime_budget.json 对应档位提供（任务卡 103 活1），并记进
    params["regime"] 一起进指纹；没配 → 现行默认一字不动。
    """
    from quant.portfolio import regime_budget as rb
    p = {
        "cash": round(money(cfg), 2),
        "position_cap": round(position_cap(cfg), 6),
        "total_pos_cap": round(total_position_cap(cfg), 6),
        "fee_rate": round(fee_rate(cfg), 8),
        "min_fee": round(min_fee(cfg), 4),
        "drawdown_line": round(drawdown_line(cfg), 6),
        "cut_ratio": round(cut_ratio(cfg), 6),
        "cash_reserve": round(cash_reserve(cfg), 6),
        "hold_days": int(hold_days(cfg)),
        # 目标持仓只数：默认取「信号.候选数量」；配置了情绪档位时由
        # regime_budget.apply_to_params 覆盖为档位值（5~10 只）。
        "max_positions": int(cget_int(cfg, "信号.候选数量", 10)),
        "version": PORTFOLIO_VERSION,
    }
    return rb.apply_to_params(p, cfg)
