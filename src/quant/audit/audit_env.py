# -*- coding: utf-8 -*-
"""审计账本 · 环境与配置读取。

与其它层同构：把「项目根在哪、数据库在哪」收在一处，并负责把
信号层 / 组合层 / 数据层 / 监控层 / 模拟层目录挂进 sys.path，
以便直接复用它们的 store（本层不复制任何一层的查询代码）。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent              # .../src/quant/audit
SRC_DIR = HERE.parents[1]                           # .../src
PROJECT_ROOT = HERE.parents[2]                      # 项目根目录
SIGNALS_DIR = SRC_DIR / "quant" / "signals"         # 信号层
DATA_DIR = SRC_DIR / "quant" / "data"               # 数据层
PORTFOLIO_DIR = SRC_DIR / "quant" / "portfolio"     # 组合与风控层
MONITOR_DIR = SRC_DIR / "quant" / "monitor"         # 监控与对账层
SIMULATION_DIR = SRC_DIR / "quant" / "simulation"   # 纸上模拟层


def ensure_paths() -> None:
    """让 import 找得到：本层 + 其余各层 + src + 项目根。"""
    for p in (str(HERE), str(SIGNALS_DIR), str(PORTFOLIO_DIR), str(DATA_DIR),
              str(MONITOR_DIR), str(SIMULATION_DIR), str(SRC_DIR),
              str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


ensure_paths()

AUDIT_VERSION = "audit-0.1.0"

SCHEMA_FILE = HERE / "audit_schema.sql"
DEFAULT_DB_REL = "data/quant_data.db"

# 事件类型枚举（与 audit_schema.sql 里的 CHECK 约束必须逐字一致）。
# 顺序 = 本文件里的登记顺序，help 与错误提示都按这个顺序显示。
EVENT_SIGNAL = "SIGNAL"
EVENT_ORDER_SUBMIT = "ORDER_SUBMIT"
EVENT_ORDER_FILL = "ORDER_FILL"
EVENT_ORDER_REJECT = "ORDER_REJECT"
EVENT_ORDER_CANCEL = "ORDER_CANCEL"
EVENT_POSITION_CHANGE = "POSITION_CHANGE"
EVENT_CASH_CHANGE = "CASH_CHANGE"
EVENT_RISK_ACTION = "RISK_ACTION"
EVENT_SNAPSHOT = "SNAPSHOT"
# 第六批（参数管控）：参数变更 / 越权改动 / 基线建立，都记在这一类里，
# 用 payload.action 区分（apply / drift / baseline_tampered / baseline）。
EVENT_PARAM_CHANGE = "PARAM_CHANGE"

EVENT_TYPES = (
    EVENT_SIGNAL, EVENT_ORDER_SUBMIT, EVENT_ORDER_FILL, EVENT_ORDER_REJECT,
    EVENT_ORDER_CANCEL, EVENT_POSITION_CHANGE, EVENT_CASH_CHANGE,
    EVENT_RISK_ACTION, EVENT_SNAPSHOT, EVENT_PARAM_CHANGE,
)

# 本批次（第一批）实际会产生的事件类型。其余类型是登记位：
# 口径先定死，后面要用的时候直接写，不必改表结构。
EVENT_TYPES_EMITTED_NOW = (
    EVENT_SIGNAL, EVENT_ORDER_SUBMIT, EVENT_ORDER_FILL, EVENT_ORDER_REJECT,
    EVENT_SNAPSHOT, EVENT_RISK_ACTION,
)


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
