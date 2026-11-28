# -*- coding: utf-8 -*-
"""监控与对账层 · 环境与配置读取。

与组合层/信号层同构：把「项目根在哪、数据库在哪」收在一处，并负责把
信号层 / 数据层 / 组合层目录挂进 sys.path，以便直接复用它们的 store。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent              # .../src/quant/monitor
SRC_DIR = HERE.parents[1]                           # .../src
PROJECT_ROOT = HERE.parents[2]                      # 项目根目录
SIGNALS_DIR = SRC_DIR / "quant" / "signals"         # 信号层目录
DATA_DIR = SRC_DIR / "quant" / "data"               # 数据层目录
PORTFOLIO_DIR = SRC_DIR / "quant" / "portfolio"     # 组合与风控层目录


def ensure_paths() -> None:
    """让 import 找得到：本层、信号层、数据层、组合层、src、项目根。"""
    for p in (str(HERE), str(SIGNALS_DIR), str(DATA_DIR), str(PORTFOLIO_DIR),
              str(SRC_DIR), str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


ensure_paths()

MONITOR_VERSION = "monitor-0.2.1"

SCHEMA_FILE = HERE / "monitor_schema.sql"
DEFAULT_DB_REL = "data/quant_data.db"


def load_cfg(explicit: str | None = None) -> dict:
    """读项目配置；读不到返回空字典（本层没有配置文件也能跑）。"""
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
