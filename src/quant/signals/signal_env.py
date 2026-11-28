# -*- coding: utf-8 -*-
"""信号层 · 环境与配置读取。

把「项目根在哪、数据库在哪、缓存落哪、参数从哪读」收在一处，
其余模块只调用这里的函数，不再各自猜路径。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent          # .../src/quant/signals
SRC_DIR = HERE.parents[1]                       # .../src
PROJECT_ROOT = HERE.parents[2]                  # 项目根目录
DATA_DIR = SRC_DIR / "quant" / "data"           # 数据层目录


def ensure_paths() -> None:
    """让 import 找得到：信号层自己、数据层目录、src、项目根。

    数据层的 trade_calendar.py / daily_snapshot.py 是平铺模块名
    （直接 import trade_calendar），所以要先把它们所在目录挂进 sys.path。
    """
    for p in (str(HERE), str(DATA_DIR), str(SRC_DIR), str(PROJECT_ROOT)):
        if p not in sys.path:
            sys.path.insert(0, p)


ensure_paths()

SIGNAL_VERSION = "signal-0.2.0"     # 0.2.0：因子窗口接入 adj_factor 复权（成交/收益仍不复权）
AS_OF_POLICY = "close-of-trade-date"        # 只用「当日及之前」的收盘数据

SCHEMA_FILE = HERE / "signal_schema.sql"
DEFAULT_DB_REL = "data/quant_data.db"
DEFAULT_CACHE_REL = "data/cache/signals"

# 离线演示池：顺序固定，保证同一输入每次得到同一份名单
DEFAULT_POOL = "600519,000001,300750,688981,002594,600000,601318,000002,600030"


def load_cfg(explicit: str | None = None) -> dict:
    """读项目配置。读不到就返回空字典——信号层没有配置文件也要能跑。"""
    ensure_paths()
    try:
        from quant.core.config import load_config
        return load_config(explicit) if explicit else load_config()
    except Exception:
        return {}


def cget(cfg: dict, key: str, default):
    """按 "信号.因子.动量窗口" 这种写法取配置值；空字符串视同「没配」。"""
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


def cget_bool(cfg: dict, key: str, default: bool) -> bool:
    value = cget(cfg, key, default)
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return bool(default)


def resolve_db(cfg: dict, override: str | None = None) -> str:
    if override:
        return os.path.abspath(override)
    try:
        from quant.core.config import resolve_path
        return str(resolve_path(cfg, "数据库.路径", DEFAULT_DB_REL))
    except Exception:
        return str(PROJECT_ROOT / DEFAULT_DB_REL)


def resolve_cache(cfg: dict, override: str | None = None) -> str:
    if override:
        return os.path.abspath(override)
    raw = str(cget(cfg, "信号.缓存目录", DEFAULT_CACHE_REL))
    p = Path(raw)
    return str(p if p.is_absolute() else (PROJECT_ROOT / p))


def pool_codes(cfg: dict, override: str | None = None) -> list:
    """标的池：配置里没写就用内置演示池。中英文逗号都认。"""
    raw = str(override) if override else str(cget(cfg, "信号.标的池", "") or DEFAULT_POOL)
    for sep in ("；", "，", " "):
        raw = raw.replace(sep, ",")
    return [c.strip() for c in raw.split(",") if c.strip()]
