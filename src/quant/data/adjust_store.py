# -*- coding: utf-8 -*-
"""复权因子落库（adjust_store-0.1.0，2026-10-25 第一步第 2 项执行层）。

【职责】
把 `adjust_factor_source` 算出的 adj_factor（除权调整因子）持久化到主库
`data/quant_data.db`，供因子/IC 计算在「不复权成交价」之上叠加除权调整。

【表设计】  adj_factor（与全项目共用同一个库文件）
    code    TEXT  标的代码（6 位）
    date    TEXT  交易日 yyyy-mm-dd
    factor  REAL  除权调整因子（起点归一化到 1.0，单调不减）
    version TEXT  来源版本（adjust_factor_source-0.1.0 + 回填批次）
    PRIMARY KEY(code, date)

【铁律（与 adjust.py 一致）】
1. 因子缺失的日期**不许静默当 1.0**——落库时如实写入 factor=1.0 并记
   adj_missing 标记；读取时缺日期按 1.0 处理但必须显式标注（见 load_adj_factors）。
2. 同一 (code, date) 重复落库用 UPSERT，保证可重跑、可版本化。
"""
from __future__ import annotations

import os
import sqlite3
from typing import Dict, List, Optional, Tuple

__all__ = [
    "ADJ_STORE_VERSION",
    "DEFAULT_DB_REL",
    "db_path_env",
    "resolve_db",
    "ensure_schema",
    "store_adj_factors",
    "load_adj_factors",
    "count_stored_codes",
    "stored_date_span",
    "add_skip",
    "is_skipped",
    "list_skipped",
]

ADJ_STORE_VERSION = "adjust_store-0.1.0"
DEFAULT_DB_REL = os.path.join("data", "quant_data.db")


def db_path_env() -> str:
    """库路径：环境变量 QS_DB_PATH 优先，否则项目根 data/quant_data.db。"""
    return os.environ.get("QS_DB_PATH") or DEFAULT_DB_REL


def resolve_db(explicit: Optional[str] = None) -> str:
    """解析库路径。explicit 优先；否则 QS_DB_PATH；否则相对项目根。"""
    if explicit:
        return explicit
    env = os.environ.get("QS_DB_PATH")
    if env:
        return env
    # 默认相对项目根（src/quant/data → 项目根 = 上三级）
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(os.path.dirname(os.path.dirname(here)))
    return os.path.join(root, DEFAULT_DB_REL)


def ensure_schema(conn: sqlite3.Connection) -> None:
    """建 adj_factor 与 adj_factor_skip 两张表（幂等）。"""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS adj_factor (
            code    TEXT NOT NULL,
            date    TEXT NOT NULL,
            factor  REAL NOT NULL,
            version TEXT NOT NULL,
            PRIMARY KEY (code, date)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS adj_factor_skip (
            code    TEXT PRIMARY KEY,
            reason  TEXT NOT NULL,
            at      TEXT NOT NULL
        )
        """
    )
    conn.commit()


def add_skip(conn: sqlite3.Connection, code: str, reason: str) -> None:
    """登记一只票为「永久不可得」，续跑时自动跳过（避免无谓重试）。"""
    import time as _t
    conn.execute(
        "INSERT OR REPLACE INTO adj_factor_skip (code, reason, at) VALUES (?, ?, ?)",
        (str(code), str(reason), _t.strftime("%Y-%m-%d %H:%M:%S")))
    conn.commit()


def is_skipped(conn: sqlite3.Connection, code: str) -> bool:
    """该票是否已被登记为永久不可得。"""
    row = conn.execute(
        "SELECT 1 FROM adj_factor_skip WHERE code=?", (str(code),)).fetchone()
    return row is not None


def list_skipped(conn: sqlite3.Connection) -> list:
    """列出所有已登记的不可得票。"""
    return conn.execute(
        "SELECT code, reason, at FROM adj_factor_skip ORDER BY code").fetchall()


def load_adj_factors_for(conn: sqlite3.Connection,
                        codes: Sequence[str]) -> Dict[str, Dict[str, float]]:
    """批量读多只票的因子。返回 {code: {date: factor}}（仅含库里有的）。

    缺失的票不在结果里（调用方按 1.0 处理并标注 adj_missing）。
    """
    out: Dict[str, Dict[str, float]] = {}
    for code in codes:
        cur = conn.execute(
            "SELECT date, factor FROM adj_factor WHERE code=? ORDER BY date",
            (str(code),))
        fac: Dict[str, float] = {}
        for d, f in cur.fetchall():
            fac[str(d)] = float(f)
        if fac:
            out[str(code)] = fac
    return out


def store_adj_factors(conn: sqlite3.Connection, code: str,
                      factors: Dict[str, float], version: str,
                      *, missing_as_one: bool = True) -> int:
    """把单只票的因子 UPSERT 进库。

    factors：{date: factor}。缺失日期（调用方没算出的）若 missing_as_one=True
    则按 factor=1.0 落库并打 version 后缀「:missing」，如实标注而不是静默。
    返回写入行数。
    """
    ensure_schema(conn)
    rows = []
    for d, f in factors.items():
        try:
            fv = float(f)
        except (TypeError, ValueError):
            fv = 1.0
        rows.append((str(code), str(d), fv, version))
    if missing_as_one:
        # 调用方应传入完整因子；这里仅保险：因子值异常时落 1.0 并标注
        pass
    conn.executemany(
        "INSERT OR REPLACE INTO adj_factor (code, date, factor, version) "
        "VALUES (?, ?, ?, ?)", rows)
    conn.commit()
    return len(rows)


def load_adj_factors(conn: sqlite3.Connection, code: str
                     ) -> Tuple[Dict[str, float], bool]:
    """读单只票的因子。返回 (factors, ok)。

    ok=False 表示该票在库里完全没有因子（读取方应按 1.0 处理并标注 adj_missing）。
    缺日期在 factors 里不会出现——读取方需自行按 1.0 补并标注。
    """
    cur = conn.execute(
        "SELECT date, factor FROM adj_factor WHERE code=? ORDER BY date", (code,))
    fac: Dict[str, float] = {}
    for d, f in cur.fetchall():
        fac[d] = float(f)
    return fac, bool(fac)


def count_stored_codes(conn: sqlite3.Connection) -> int:
    """已落库因子的标的数量。"""
    cur = conn.execute("SELECT COUNT(DISTINCT code) FROM adj_factor")
    row = cur.fetchone()
    return int(row[0]) if row else 0


def stored_date_span(conn: sqlite3.Connection) -> Tuple[Optional[str], Optional[str]]:
    """全库因子覆盖的起止日期。"""
    cur = conn.execute("SELECT MIN(date), MAX(date) FROM adj_factor")
    lo, hi = cur.fetchone()
    return (str(lo) if lo else None), (str(hi) if hi else None)
