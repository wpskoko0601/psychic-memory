# -*- coding: utf-8 -*-
"""纸上模拟层 · 环境与配置读取。

把「项目根在哪、数据库在哪、参数从哪读」收在一处，其余模块只调用这里的函数。
同时负责把「本层 / 信号层 / 组合层 / 数据层 / src / 项目根」挂进 sys.path，
这样本层可以直接 import 信号层的 store、组合层的 store 与数据层的 trade_calendar。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent           # .../src/quant/simulation
SRC_DIR = HERE.parents[1]                        # .../src
PROJECT_ROOT = HERE.parents[2]                   # 项目根目录
SIGNALS_DIR = SRC_DIR / "quant" / "signals"      # 信号层目录
PORTFOLIO_DIR = SRC_DIR / "quant" / "portfolio"  # 组合与风控层目录
DATA_DIR = SRC_DIR / "quant" / "data"            # 数据层目录
AUDIT_DIR = SRC_DIR / "quant" / "audit"          # 审计账本层目录（本层跑完要记账）


def ensure_paths() -> None:
    """让 import 找得到：本层、信号层、组合层、数据层、审计层、src、项目根。

    各层模块都是平铺模块名（import signal_store / portfolio_store / trade_calendar），
    所以要把它们的目录都挂进 sys.path。
    """
    for p in (str(HERE), str(SIGNALS_DIR), str(PORTFOLIO_DIR),
              str(DATA_DIR), str(AUDIT_DIR), str(SRC_DIR), str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


ensure_paths()

SIMULATION_VERSION = "simulation-0.4.0"     # 0.4.0：T+1 开盘可成交性校验（涨停买不进/跌停卖不出/停牌），缺价与不可成交改为拒单留痕，不再中断重放

SCHEMA_FILE = HERE / "simulation_schema.sql"
DEFAULT_DB_REL = "data/quant_data.db"


def load_cfg(explicit: str | None = None) -> dict:
    """读项目配置；读不到返回空字典（本层没有配置文件也能跑，用默认值）。"""
    ensure_paths()
    try:
        from quant.core.config import load_config
        return load_config(explicit) if explicit else load_config()
    except Exception:
        return {}


def resolve_db(cfg: dict, override: str | None = None) -> str:
    if override:
        return os.path.abspath(override)
    try:
        from quant.core.config import resolve_path
        return str(resolve_path(cfg, "数据库.路径", DEFAULT_DB_REL))
    except Exception:
        return str(PROJECT_ROOT / DEFAULT_DB_REL)
