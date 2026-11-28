# -*- coding: utf-8 -*-
"""监控与对账层 · 落库与查询。

只做三件事：建表、幂等写入、读回来。
「同输入连跑两次不重复落库」由两处一起保证：
  · rec_id 由 (交易日, 对账指纹) 推导，同样的输入算出同样的 rec_id；
  · 数据库层 reconciliation 还有 UNIQUE (trade_date, fingerprint) 兜底。
"""

from __future__ import annotations

import os
import sqlite3
from typing import Dict, List, Optional, Sequence, Tuple

import monitor_env

REC_COLUMNS = (
    "rec_id", "trade_date", "run_at", "monitor_version", "fingerprint",
    "diff_count", "block_count", "warn_count", "info_count", "heartbeat_ok", "note",
)

DIFF_COLUMNS = ("rec_id", "trade_date", "diff_type", "severity", "ref_id", "detail")

HEARTBEAT_COLUMNS = ("layer", "trade_date", "status", "last_record_id", "detail")


def connect(db_path: str) -> sqlite3.Connection:
    folder = os.path.dirname(os.path.abspath(db_path))
    if folder:
        os.makedirs(folder, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_schema(conn: sqlite3.Connection, schema_path: Optional[str] = None) -> str:
    path = str(schema_path or monitor_env.SCHEMA_FILE)
    if not os.path.isfile(path):
        raise FileNotFoundError("找不到建表 SQL：%s" % path)
    with open(path, encoding="utf-8") as fh:
        sql = fh.read()
    conn.executescript(sql)
    conn.commit()
    return path


def table_columns(conn: sqlite3.Connection, table: str) -> List[str]:
    return [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]


# ---------------------------------------------------------------------------
# 写入（幂等）
# ---------------------------------------------------------------------------
def find_rec(conn: sqlite3.Connection, trade_date: str,
             fingerprint: str) -> Optional[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM reconciliation WHERE trade_date = ? AND fingerprint = ?",
        (str(trade_date), str(fingerprint))).fetchone()


def save_rec(conn: sqlite3.Connection, meta: Dict,
             diffs: Sequence[Dict],
             heartbeats: Sequence[Dict]) -> Tuple[str, bool]:
    """写一次对账结果。返回 (rec_id, 是否复用)。"""
    existing = find_rec(conn, meta["trade_date"], meta["fingerprint"])
    if existing is not None:
        return str(existing["rec_id"]), True

    conn.execute(
        "INSERT INTO reconciliation (%s) VALUES (%s)"
        % (", ".join(REC_COLUMNS), ", ".join("?" * len(REC_COLUMNS))),
        tuple(meta.get(c) for c in REC_COLUMNS))

    conn.executemany(
        "INSERT INTO reconciliation_diff (%s) VALUES (%s)"
        % (", ".join(DIFF_COLUMNS), ", ".join("?" * len(DIFF_COLUMNS))),
        [tuple(d.get(c) for c in DIFF_COLUMNS) for d in diffs])

    conn.executemany(
        "INSERT INTO monitor_heartbeat (%s) VALUES (%s) "
        "ON CONFLICT(layer, trade_date) DO UPDATE SET "
        "status=excluded.status, last_record_id=excluded.last_record_id, "
        "detail=excluded.detail"
        % (", ".join(HEARTBEAT_COLUMNS), ", ".join("?" * len(HEARTBEAT_COLUMNS))),
        [tuple(h.get(c) for c in HEARTBEAT_COLUMNS) for h in heartbeats])

    conn.commit()
    return str(meta["rec_id"]), False


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def latest_rec(conn: sqlite3.Connection, trade_date: Optional[str] = None
               ) -> Optional[sqlite3.Row]:
    if trade_date:
        return conn.execute(
            "SELECT * FROM reconciliation WHERE trade_date = ? "
            "ORDER BY run_at DESC LIMIT 1", (str(trade_date),)).fetchone()
    return conn.execute(
        "SELECT * FROM reconciliation ORDER BY trade_date DESC, run_at DESC LIMIT 1").fetchone()


def rec_diffs(conn: sqlite3.Connection, rec_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM reconciliation_diff WHERE rec_id = ? "
        "ORDER BY severity DESC, diff_id", (str(rec_id),)).fetchall()


def rec_heartbeats(conn: sqlite3.Connection, rec_id: Optional[str] = None,
                   trade_date: Optional[str] = None) -> List[sqlite3.Row]:
    if trade_date:
        return conn.execute(
            "SELECT * FROM monitor_heartbeat WHERE trade_date = ? "
            "ORDER BY layer", (str(trade_date),)).fetchall()
    return conn.execute(
        "SELECT * FROM monitor_heartbeat ORDER BY trade_date DESC, layer").fetchall()


def recent_recs(conn: sqlite3.Connection, limit: int = 10) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM reconciliation ORDER BY trade_date DESC, run_at DESC LIMIT ?",
        (int(limit),)).fetchall()


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
