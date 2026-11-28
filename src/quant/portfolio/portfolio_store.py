# -*- coding: utf-8 -*-
"""组合与风控层 · 落库与查询。

只做三件事：建表、幂等写入、读回来。
「同输入连跑两次不重复落库」由两处一起保证：
  · plan_id 由 (交易日, 计划指纹) 推导，同样的输入算出同样的 plan_id；
  · 数据库层 portfolio_order 还有 UNIQUE (plan_id, code, side) 兜底。
"""

from __future__ import annotations

import os
import sqlite3
from typing import Dict, List, Optional, Sequence, Tuple

import portfolio_env

# portfolio_order 的固定列（顺序无关，只用于 INSERT 拼列）
ORDER_COLUMNS = (
    "plan_id", "trade_date", "signal_id", "snapshot_version", "code", "side",
    "shares", "ref_price", "amount", "fee", "reason",
)

HOLDING_COLUMNS = ("plan_id", "trade_date", "code", "name", "shares", "target_value", "weight")

RISK_COLUMNS = ("plan_id", "trade_date", "code", "rule", "severity", "before_value",
                "after_value", "detail")

RUN_COLUMNS = (
    "plan_id", "trade_date", "created_at", "portfolio_version", "signal_run_id",
    "snapshot_version", "cash", "cash_available", "position_cap", "total_pos_cap",
    "fee_rate", "min_fee",
    "drawdown_line", "cut_ratio", "target_count", "order_count", "buy_count",
    "sell_count", "used_amount", "cash_left", "risk_event_count", "fingerprint",
    "config_fingerprint", "note",
)

# 老库补列：跨计划资金台账引入的 cash_available
_MIGRATIONS = (
    ("portfolio_run", "cash_available", "REAL NOT NULL DEFAULT 0"),
)


def _migrate_columns(conn: sqlite3.Connection) -> None:
    """给已存在的老表补新列；已有该列则跳过（幂等）。"""
    for table, col, decl in _MIGRATIONS:
        try:
            cols = table_columns(conn, table)
        except sqlite3.Error:
            continue
        if col not in cols:
            conn.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, decl))


# 非空新列兜底：调用方构造的 meta 可能没有这些键
_NULL_DEFAULTS = {"cash_available": 0.0}


def _meta_value(meta: Dict, col: str):
    value = meta.get(col)
    if value is None and col in _NULL_DEFAULTS:
        return _NULL_DEFAULTS[col]
    return value


def connect(db_path: str) -> sqlite3.Connection:
    folder = os.path.dirname(os.path.abspath(db_path))
    if folder:
        os.makedirs(folder, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_schema(conn: sqlite3.Connection, schema_path: Optional[str] = None) -> str:
    path = str(schema_path or portfolio_env.SCHEMA_FILE)
    if not os.path.isfile(path):
        raise FileNotFoundError("找不到建表 SQL：%s" % path)
    with open(path, encoding="utf-8") as fh:
        sql = fh.read()
    conn.executescript(sql)
    _migrate_columns(conn)
    conn.commit()
    return path


def table_columns(conn: sqlite3.Connection, table: str) -> List[str]:
    return [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]


# ---------------------------------------------------------------------------
# 写入（幂等）
# ---------------------------------------------------------------------------
def find_plan(conn: sqlite3.Connection, trade_date: str, fingerprint: str) -> Optional[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_run WHERE trade_date = ? AND fingerprint = ?",
        (str(trade_date), str(fingerprint))).fetchone()


def save_plan(conn: sqlite3.Connection, run_meta: Dict,
              orders: Sequence[Dict], holdings: Sequence[Dict],
              risks: Sequence[Dict]) -> Tuple[str, bool]:
    """写一次规划的元信息 + 下单清单 + 目标持仓 + 风控记录。返回 (plan_id, 是否复用)。"""
    existing = find_plan(conn, run_meta["trade_date"], run_meta["fingerprint"])
    if existing is not None:
        return str(existing["plan_id"]), True

    conn.execute(
        "INSERT INTO portfolio_run (%s) VALUES (%s)"
        % (", ".join(RUN_COLUMNS), ", ".join("?" * len(RUN_COLUMNS))),
        tuple(_meta_value(run_meta, c) for c in RUN_COLUMNS))

    conn.executemany(
        "INSERT INTO portfolio_order (%s) VALUES (%s)"
        % (", ".join(ORDER_COLUMNS), ", ".join("?" * len(ORDER_COLUMNS))),
        [tuple(o.get(c) for c in ORDER_COLUMNS) for o in orders])

    conn.executemany(
        "INSERT INTO portfolio_holding (%s) VALUES (%s)"
        % (", ".join(HOLDING_COLUMNS), ", ".join("?" * len(HOLDING_COLUMNS))),
        [tuple(h.get(c) for c in HOLDING_COLUMNS) for h in holdings])

    conn.executemany(
        "INSERT INTO risk_event (%s) VALUES (%s)"
        % (", ".join(RISK_COLUMNS), ", ".join("?" * len(RISK_COLUMNS))),
        [tuple(r.get(c) for c in RISK_COLUMNS) for r in risks])

    conn.commit()
    return str(run_meta["plan_id"]), False


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def latest_plan(conn: sqlite3.Connection, trade_date: Optional[str] = None) -> Optional[sqlite3.Row]:
    if trade_date:
        return conn.execute(
            "SELECT * FROM portfolio_run WHERE trade_date = ? ORDER BY created_at DESC LIMIT 1",
            (str(trade_date),)).fetchone()
    return conn.execute(
        "SELECT * FROM portfolio_run ORDER BY trade_date DESC, created_at DESC LIMIT 1").fetchone()


def plan_orders(conn: sqlite3.Connection, plan_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_order WHERE plan_id = ? ORDER BY side, code", (str(plan_id),)).fetchall()


def plan_holdings(conn: sqlite3.Connection, plan_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_holding WHERE plan_id = ? ORDER BY code", (str(plan_id),)).fetchall()


def plan_risks(conn: sqlite3.Connection, plan_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM risk_event WHERE plan_id = ? ORDER BY event_id", (str(plan_id),)).fetchall()


def recent_plans(conn: sqlite3.Connection, limit: int = 10) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM portfolio_run ORDER BY trade_date DESC, created_at DESC LIMIT ?",
        (int(limit),)).fetchall()


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
