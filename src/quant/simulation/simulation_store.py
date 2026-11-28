# -*- coding: utf-8 -*-
"""纸上模拟层 · 落库与查询。

只写 simulation_ 开头的四张表；读信号层/组合层的表时只读不写。

幂等口径（2026-10-17 卡④ 修正）：同 fingerprint **不新增行**，但把这一行
**连同三张子表整只刷新**成这次的结果。旧做法「汇总只补 NULL、子表无条件写」
会留下自相矛盾的 run（Q19 的 -1.823% vs -2.958%），已废弃。
"""

from __future__ import annotations

import sqlite3
from typing import Dict, List, Optional, Sequence, Tuple

import simulation_env

SIMULATION_VERSION = simulation_env.SIMULATION_VERSION


def connect(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_schema(conn: sqlite3.Connection) -> None:
    sql = simulation_env.SCHEMA_FILE.read_text(encoding="utf-8")
    conn.executescript(sql)
    _migrate_columns(conn)
    conn.commit()


# 老库补列：skipped 口径拆成 买 / 卖 两类
_MIGRATIONS = (
    ("simulation_run", "skipped_buy", "INTEGER NOT NULL DEFAULT 0"),
    ("simulation_run", "skipped_sell", "INTEGER NOT NULL DEFAULT 0"),
    # 统一指标模块（第五批）：老库补三列，可空 —— 算不出就落 NULL。
    ("simulation_run", "sharpe", "REAL"),
    ("simulation_run", "turnover_total", "REAL"),
    ("simulation_run", "turnover_annual", "REAL"),
    # 批2 再补三列：让九项**每一项**都有落库对照物（独立复核才比得动）。
    ("simulation_run", "annual_return", "REAL"),
    ("simulation_run", "win_rate_daily", "REAL"),
    ("simulation_run", "n_days", "INTEGER"),
    # 第六批·滑点建模：这一期是按几 bp 跑的，必须能事后查（否则两期结果差多少都对不上账）。
    # 可空：老 run 没有这一列的值，是「当时还没有滑点这回事」，不是 0。
    ("simulation_run", "slippage_bps", "REAL"),
    ("simulation_run", "slippage_model_json", "TEXT"),
    # 滑点观测落地（2026-10-23 审计遗留候选）：委托参考价 vs 成交价逐笔落库，
    # 攒 300~900 笔标定样本（slippage_audit 已有内存汇总，这里补持久层）。
    ("simulation_trade", "ref_price", "REAL"),
    ("simulation_trade", "fill_price", "REAL"),
)

# 第五批新加的六个指标列（批1 三列 + 批2 三列）现在跟其余列一样，同指纹重跑
# 一律按本次结果刷新 —— 「只补 NULL」的旧口径已于 2026-10-17 卡④取消（见 save_run）。


def _migrate_columns(conn: sqlite3.Connection) -> None:
    """给已存在的老表补新列；已有该列则跳过（幂等）。"""
    for table, col, decl in _MIGRATIONS:
        try:
            cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]
        except sqlite3.Error:
            continue
        if col not in cols:
            conn.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, decl))


def find_run(conn: sqlite3.Connection, fingerprint: str) -> Optional[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM simulation_run WHERE fingerprint = ?",
        (fingerprint,)).fetchone()


def save_run(conn: sqlite3.Connection, meta: Dict) -> Tuple[str, bool]:
    """写一次模拟运行的元信息。返回 (run_id, 是否复用了已有记录)。

    幂等：同指纹已有记录时**不新增行**，只把这一行**整只刷新**成这次的结果
    （2026-10-17 卡④拍板，取代 2026-10-16 的「只补 NULL 指标列」）。

    为什么改：旧做法在同指纹复用时早返回、汇总列一个字不动，而子表
    （daily / trade / position）却是无条件写的 —— 行情或日历补齐多出一天时，
    曲线被重写、汇总被冻住，这条 run 就永久自相矛盾（Q19：
    sim-2026-09-30-2026-10-16-f5cd58c12b65 汇总 -1.823% vs 逐日 -2.958%）。
    **原则：要么整行复用、要么整只更新，不能一半冻结一半覆盖。**

    `created_at` 保持首次生成时间不刷新 —— 它记的是「这条 run 何时第一次出现」，
    重跑不该把它改成今天；`run_id` / `fingerprint` 同值，刷新也无意义。
    """
    existing = find_run(conn, meta["fingerprint"])
    if existing is not None:
        run_id = str(_row_value(existing, "run_id", 0))
        _overwrite_run(conn, run_id, meta)
        conn.commit()
        return run_id, True
    conn.execute(
        "INSERT INTO simulation_run (run_id, start_date, end_date, created_at, "
        "simulation_version, initial_cash, plan_count, trade_count, skipped_count, "
        "skipped_buy, skipped_sell, "
        "end_cash, position_value, total_value, total_pnl, total_pnl_pct, "
        "max_drawdown, fingerprint, note, "
        "sharpe, turnover_total, turnover_annual, "
        "annual_return, win_rate_daily, n_days, "
        "slippage_bps, slippage_model_json) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
        "?, ?, ?, ?, ?, ?, ?, ?)",
        (meta["run_id"], meta["start_date"], meta["end_date"], meta["created_at"],
         meta["simulation_version"], meta["initial_cash"], meta["plan_count"],
         meta["trade_count"], meta["skipped_count"],
         meta.get("skipped_buy") or 0, meta.get("skipped_sell") or 0,
         meta["end_cash"],
         meta["position_value"], meta["total_value"], meta["total_pnl"],
         meta["total_pnl_pct"], meta["max_drawdown"], meta["fingerprint"],
         meta.get("note"),
         meta.get("sharpe"), meta.get("turnover_total"),
         meta.get("turnover_annual"),
         meta.get("annual_return"), meta.get("win_rate_daily"),
         meta.get("n_days"),
         meta.get("slippage_bps"), meta.get("slippage_model_json")))
    conn.commit()
    return str(meta["run_id"]), False


def _row_value(row, key: str, index: int):
    """从一行里取字段：优先按列名（sqlite3.Row），退化为按位置（普通 tuple）。

    连接的 row_factory 不一定开着（自检里用的就是普通连接），补空逻辑
    对两种行都不能崩。
    """
    try:
        return row[key]
    except (IndexError, KeyError, TypeError):
        return row[index]


# 同指纹重跑时**不覆盖**的列：run_id 是主键、created_at 记首跑时刻、
# fingerprint 本来就相同。其余列一律按这次的结果覆盖。
_OVERWRITE_SKIP = ("run_id", "created_at", "fingerprint")


def _overwrite_run(conn: sqlite3.Connection, run_id: str, meta: Dict) -> int:
    """把同指纹的既有行整只刷新成这次的结果（不碰 _OVERWRITE_SKIP 三列）。

    只更新「表里真有这一列**且** meta 里真有这个键」的列 —— meta 没有的键
    不写 NULL，避免把别人的值清空（例如零滑点 run 不带 slippage_bps）。
    返回更新的列数，用于自检和日志。
    """
    cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(simulation_run)")]
    sets: List[str] = []
    args: List[object] = []
    for col in cols:
        if col in _OVERWRITE_SKIP or col not in meta:
            continue
        val = meta[col]
        if val is None:
            continue
        sets.append("%s = ?" % col)
        args.append(val)
    if not sets:
        return 0
    args.append(str(run_id))
    conn.execute("UPDATE simulation_run SET %s WHERE run_id = ?"
                 % ", ".join(sets), tuple(args))
    return len(sets)


def _insert_trade(conn: sqlite3.Connection, run_id: str, t: Dict) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO simulation_trade (run_id, trade_date, code, name, "
        "side, shares, price, amount, fee, realized_pnl, ref_price, fill_price, "
        "ref_plan_id, ref_signal_id, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (run_id, t["trade_date"], t["code"], t.get("name") or "", t["side"],
         t["shares"], t["price"], t["amount"], t["fee"], t.get("realized_pnl"),
         t.get("ref_price"), t.get("fill_price"),
         t["ref_plan_id"], t.get("ref_signal_id") or "", t.get("reason") or ""))


def _insert_position(conn: sqlite3.Connection, run_id: str, p: Dict) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO simulation_position (run_id, code, name, shares, "
        "cost_price, cost_value, open_date, status, close_date, close_price, "
        "realized_pnl) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (run_id, p["code"], p.get("name") or "", p["shares"], p["cost_price"],
         p["cost_value"], p["open_date"], p["status"], p.get("close_date"),
         p.get("close_price"), p.get("realized_pnl")))


def _insert_daily(conn: sqlite3.Connection, run_id: str, d: Dict) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO simulation_daily (run_id, trade_date, cash, "
        "position_value, total_value, pnl_float, realized_pnl, drawdown, note) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (run_id, d["trade_date"], d["cash"], d["position_value"],
         d["total_value"], d["pnl_float"], d["realized_pnl"], d["drawdown"],
         d.get("note") or ""))


def save_trades(conn: sqlite3.Connection, run_id: str, trades: Sequence[Dict]) -> None:
    for t in trades:
        _insert_trade(conn, run_id, t)
    conn.commit()


def save_positions(conn: sqlite3.Connection, run_id: str,
                   positions: Sequence[Dict]) -> None:
    for p in positions:
        _insert_position(conn, run_id, p)
    conn.commit()


def save_dailies(conn: sqlite3.Connection, run_id: str,
                 dailies: Sequence[Dict]) -> None:
    for d in dailies:
        _insert_daily(conn, run_id, d)
    conn.commit()


def save_children(conn: sqlite3.Connection, run_id: str,
                  trades: Sequence[Dict], positions: Sequence[Dict],
                  dailies: Sequence[Dict], replace: bool = False) -> None:
    """一次写三张子表（**同一事务**，中途失败整体回滚）。

    `replace=True` 先清掉该 run 的旧子行再写 —— 同指纹重跑时用。
    为什么必须清：`INSERT OR IGNORE` / `INSERT OR REPLACE` 只按唯一键覆盖，
    **多余的行不会消失**。曲线从 8 天变回 7 天，第 8 天会一直挂在那里，
    于是「汇总说 7 天、daily 表却有 8 行」这类矛盾又冒出来。
    """
    if replace:
        for table in ("simulation_trade", "simulation_position", "simulation_daily"):
            conn.execute("DELETE FROM %s WHERE run_id = ?" % table, (str(run_id),))
    for t in trades:
        _insert_trade(conn, run_id, t)
    for p in positions:
        _insert_position(conn, run_id, p)
    for d in dailies:
        _insert_daily(conn, run_id, d)
    conn.commit()


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def latest_run(conn: sqlite3.Connection, trade_date: Optional[str] = None
               ) -> Optional[sqlite3.Row]:
    sql = "SELECT * FROM simulation_run"
    args: List[object] = []
    if trade_date:
        sql += " WHERE end_date <= ?"
        args.append(trade_date)
    sql += " ORDER BY created_at DESC, run_id DESC LIMIT 1"
    return conn.execute(sql, args).fetchone()


def recent_runs(conn: sqlite3.Connection, limit: int = 10) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM simulation_run ORDER BY created_at DESC, run_id DESC LIMIT ?",
        (int(limit),)))


def run_trades(conn: sqlite3.Connection, run_id: str) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM simulation_trade WHERE run_id = ? ORDER BY trade_date, trade_id",
        (run_id,)))


def run_positions(conn: sqlite3.Connection, run_id: str) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM simulation_position WHERE run_id = ? ORDER BY code",
        (run_id,)))


def run_dailies(conn: sqlite3.Connection, run_id: str) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM simulation_daily WHERE run_id = ? ORDER BY trade_date",
        (run_id,)))


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
