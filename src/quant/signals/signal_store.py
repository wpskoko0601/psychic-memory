# -*- coding: utf-8 -*-
"""信号层 · 落库与查询。

只做三件事：建表、幂等写入、读回来。
「同输入连跑两次不重复落库」这条纪律由两处一起保证：
  · run_id 由 (交易日, 名单指纹) 推导，同样的输入算出同样的 run_id；
  · 数据库层还有 UNIQUE (trade_date, fingerprint) 兜底。
"""

from __future__ import annotations

import datetime as dt
import json
import os
import sqlite3
from typing import Dict, List, Optional, Sequence, Tuple

import factor_lib as fl
import signal_env

QUOTE_COLUMNS = (
    "trade_date", "code", "name", "open", "high", "low", "close",
    "volume", "amount", "run_id", "source", "created_at",
)

# signal_row 里除因子列以外的固定列（顺序无关，只用于校验）
ROW_BASE_COLUMNS = (
    "run_id", "trade_date", "code", "name", "close", "pct_chg", "factors_json", "score",
    "rank", "signal_type", "tradable", "untradable_code", "untradable_reason", "reason",
    "signal_version", "data_version_tag", "created_at",
    "filter_reason", "filter_hit",
)


def connect(db_path: str) -> sqlite3.Connection:
    """打开数据库。库文件不存在时 sqlite 会自动建一个空库，建表交给 init_schema。"""
    folder = os.path.dirname(os.path.abspath(db_path))
    if folder:
        os.makedirs(folder, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


# 老库补列（SQLite 没有 ADD COLUMN IF NOT EXISTS，先查 PRAGMA 再决定加不加）
# 表数/列数只增不减：既有列一律不动。
_MIGRATIONS = (
    # 准入过滤台账（四条硬过滤的剔除计数与明细）
    ("signal_run", "universe_filter", "TEXT"),
    ("signal_run", "universe_filter_json", "TEXT"),
    # 补跑标记（2026-10-23 甲方拍板）：backfill=1 的名单是「事后回补的连续账」，
    # 不参与因子/参数评估；snapshot_version 记录喂它的是哪份行情快照。
    ("signal_run", "backfill", "INTEGER NOT NULL DEFAULT 0"),
    ("signal_run", "snapshot_version", "TEXT"),
    # 每日决策版本锁（2026-10-27）：同日第一份真实行情、非补跑的 run 标 1；
    # 下游 latest_run 只认它，降级缓存/事后补跑不再覆盖当日决策。
    ("signal_run", "is_decision", "INTEGER NOT NULL DEFAULT 0"),
    # 信号有效性判据（2026-11-04 P0）：光有 278 行不算产了信号 ——
    # 盘前缓存/断供会让 close 全空、tradable 全 0（untradable_code=NO_DATA），
    # 旧闸门只数行数，于是空壳 run 一路绿灯。这里把「有没有结论」落成可查的元数据。
    ("signal_run", "tradable_count", "INTEGER"),
    ("signal_run", "no_data_ratio", "REAL"),
    ("signal_run", "quote_has_trade_date", "INTEGER"),
    # data_gap = 空壳/断供 run（tradable=0），latest_run 一律不再选中。
    ("signal_run", "run_status", "TEXT"),
    # 【2026-11-05 决策模式】filter = 过滤剔除后按既有 rank 取前 N 只等权（决策位）；top10 = 原有选股。
    # 影子 run（is_shadow=1）只记录不决策，latest_run 在所有分支排除。
    ("signal_run", "decision_mode", "TEXT"),
    ("signal_run", "is_shadow", "INTEGER NOT NULL DEFAULT 0"),
    ("signal_run", "shadow_of", "TEXT"),            # 影子 run 对应的决策 run_id
    ("signal_run", "filter_counts_json", "TEXT"),   # 4 条过滤各自剔除数（JSON）
    ("signal_run", "filter_dropped_json", "TEXT"),  # 被剔明细（代码/名称/命中原因，JSON）
    ("signal_run", "pool_remaining", "INTEGER"),    # 过滤后剩余只数（诊断用，不等于实际入选）
    ("signal_run", "pool_thin", "INTEGER"),         # 1=剩余池 < 30 只（告警，不转现金）
    ("signal_run", "filter_selected_count", "INTEGER"),  # 过滤后按 rank 实际入选只数（前 N）
    ("signal_run", "filter_rules_active", "INTEGER"),    # 当日实际生效的过滤条数（配置关闭/无数据不计）
    ("signal_run", "selection_rule", "TEXT"),       # filter_then_rank_top_n / filter_keep_all
    ("signal_run", "filter_skipped_json", "TEXT"),  # 被跳过的过滤，如 {"PB":"no_data_source"}
    # 【2026-11-05 池口径】本应取到（准入剔除后进入取数阶段的只数），与 universe_size
    # （实际取到）分开记：旧判据拿落库行数当分母，池子缩水时阈值跟着缩、检查失效。
    # 旧 run 补列后为 NULL（不回填猜测值），signal_health 见到 NULL 按 legacy 判红。
    ("signal_run", "pool_intent_count", "INTEGER"),
    # 行级：为什么这只票没进决策（空串=入选或不可交易）
    ("signal_row", "filter_reason", "TEXT"),
    ("signal_row", "filter_hit", "INTEGER"),
)


def _migrate_columns(conn: sqlite3.Connection) -> List[str]:
    """给已存在的老表补新列，幂等；返回本次真正加上的列名。"""
    added: List[str] = []
    for table, col, decl in _MIGRATIONS:
        try:
            cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]
        except sqlite3.Error:
            continue
        if cols and col not in cols:
            conn.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, decl))
            added.append("%s.%s" % (table, col))
    if added:
        conn.commit()
    return added


def init_schema(conn: sqlite3.Connection, schema_path: Optional[str] = None) -> str:
    """执行 signal_schema.sql（幂等）。返回实际使用的 SQL 文件路径。"""
    path = str(schema_path or signal_env.SCHEMA_FILE)
    if not os.path.isfile(path):
        raise FileNotFoundError("找不到建表 SQL：%s" % path)
    with open(path, encoding="utf-8") as fh:
        sql = fh.read()
    conn.executescript(sql)
    _migrate_columns(conn)          # 老库：新列靠这里补（CREATE TABLE IF NOT EXISTS 不管已存在的表）
    conn.commit()
    return path


def table_columns(conn: sqlite3.Connection, table: str) -> List[str]:
    return [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]


def ensure_factor_columns(conn: sqlite3.Connection, specs: Sequence[fl.FactorSpec]) -> List[str]:
    """给「登记了 column 但表里还没有」的因子自动补列，这样加因子不用改主流程。"""
    existing = set(table_columns(conn, "signal_row"))
    added = []
    for spec in specs:
        if spec.column and spec.column not in existing:
            conn.execute('ALTER TABLE signal_row ADD COLUMN "%s" REAL' % spec.column)
            existing.add(spec.column)
            added.append(spec.column)
    if added:
        conn.commit()
    return added


# ---------------------------------------------------------------------------
# 数据层快照：信号层只读它、只登记自己用了哪一版
# ---------------------------------------------------------------------------
def latest_data_snapshot(conn: sqlite3.Connection, trade_date: str) -> Optional[sqlite3.Row]:
    """取某个交易日最新的一版数据层快照；没有就返回 None（不是错误）。"""
    try:
        return conn.execute(
            "SELECT * FROM data_snapshot WHERE trade_date = ? "
            "ORDER BY captured_at DESC, snapshot_id DESC LIMIT 1", (str(trade_date),)).fetchone()
    except sqlite3.Error:
        return None


def link_data_snapshot(conn: sqlite3.Connection, artifact_id: str, snapshot_id: str,
                       linked_at: str, note: str = "") -> bool:
    """把「这份名单用了哪版数据」登记进 artifact_snapshot_link。

    直接写这条表（表结构由数据层定义），不去调用数据层模块里的同名封装，
    免得两边签名一改就悄悄失配。写不进去也不抛错，只返回 False。
    """
    if not snapshot_id:
        return False
    try:
        conn.execute(
            "INSERT OR IGNORE INTO artifact_snapshot_link (artifact_id, snapshot_id, linked_at, note) "
            "VALUES (?, ?, ?, ?)", (str(artifact_id), str(snapshot_id), str(linked_at), note))
        conn.commit()
        return True
    except sqlite3.Error:
        return False


def artifact_links(conn: sqlite3.Connection, artifact_id: str) -> List[sqlite3.Row]:
    try:
        return conn.execute(
            "SELECT * FROM artifact_snapshot_link WHERE artifact_id = ?", (str(artifact_id),)).fetchall()
    except sqlite3.Error:
        return []


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------
def find_run(conn: sqlite3.Connection, trade_date: str, fingerprint: str) -> Optional[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM signal_run WHERE trade_date = ? AND fingerprint = ?",
        (str(trade_date), str(fingerprint))).fetchone()


def save_run(conn: sqlite3.Connection, meta: Dict, rows: Sequence[Dict],
             factor_rows: Sequence[Dict]) -> Tuple[str, bool]:
    """写一次运行的元信息 + 名单 + 因子长表。返回 (run_id, 是否复用了已有记录)。"""
    existing = find_run(conn, meta["trade_date"], meta["fingerprint"])
    if existing is not None:
        return str(existing["run_id"]), True

    meta = dict(meta)
    meta.setdefault("backfill", 0)
    if meta.get("backfill") is None:
        meta["backfill"] = 0
    # 每日决策版本锁（2026-10-27）：同一天第一份「真实行情 + 非补跑」的 run
    # 标 is_decision=1；后续降级缓存/补跑/不同池的重跑一律 0。
    # 下游 latest_run 只认 decision，避免 10-16 那种「第二天补跑的 6 只缓存池
    # 盖掉当天真实 300 只」的事再发生。
    # 【2026-11-04 修·信号有效性判据（P0）】
    # 元数据必须回答「这次到底有没有结论」，而不是只有行数：
    #   tradable_count       = 名单里 tradable=1 的行数（能买的票）
    #   no_data_ratio        = untradable_code=NO_DATA 的行数 / 总行数
    #   quote_has_trade_date = 是否有当日 K 线（close 非空；save_quotes 只落当日那根）
    row_n = len(rows)
    meta.setdefault("tradable_count", sum(1 for r in rows if int(r.get("tradable") or 0) == 1))
    meta.setdefault("no_data_ratio",
                    round(sum(1 for r in rows if str(r.get("untradable_code") or "") == "NO_DATA")
                          / float(row_n), 6) if row_n else 1.0)
    meta.setdefault("quote_has_trade_date",
                    1 if any(r.get("close") is not None for r in rows) else 0)
    meta.setdefault("run_status", None)
    # tradable=0 的 run 一律标 data_gap：它不配占决策位，也不该被 latest_run 当成当日名单。
    if meta.get("run_status") is None and int(meta.get("tradable_count") or 0) == 0:
        meta["run_status"] = "data_gap"

    # 【2026-11-05】影子模型隔离：is_shadow=1 的 run 无论调用方传什么，一律不占决策位。
    # 这是数据层兜底，调用方不用记得传 is_decision=0。
    meta.setdefault("decision_mode", None)
    meta.setdefault("is_shadow", 0)
    if int(meta.get("is_shadow") or 0) == 1:
        meta["is_decision"] = 0
    meta.setdefault("is_decision", None)
    if meta.get("is_decision") is None:
        meta["is_decision"] = 0
        if int(meta.get("is_realtime") or 0) == 1 and not int(meta.get("backfill") or 0):
            # 【2026-11-04 修·空壳 run 不许占决策位】
            # 决策位的正确含义 = 「当天第一份**有结论**的真实行情 run」。
            # 起因：开机守卫任务（/SC ONSTART）在 06:52 盘前跑了一次引擎 —— 那时当天还没开盘，
            # 行情源取不到当天收盘 ⇒ 278 行 close 全空、tradable 全 0（untradable_code=NO_DATA），
            # 却因为 is_realtime=1 而抢到 is_decision=1
            # ⇒ 当天 15:35 的正常跑反而拿不到决策位（prior 已占位）⇒ latest_run 一直返回那份空壳。
            # ⇒ 判据加三条：**本次 run 至少一行 tradable=1** 才配当决策；
            #   **占着决策位的 prior 也必须有可交易行，且没被标 data_gap**（存量空壳不占位，不改历史行）。
            has_tradable = any(int(r.get("tradable") or 0) == 1 for r in rows)
            prior = conn.execute(
                "SELECT 1 FROM signal_run WHERE trade_date = ? AND is_decision = 1"
                + _not_data_gap(conn) +
                " AND EXISTS (SELECT 1 FROM signal_row "
                "WHERE signal_row.run_id = signal_run.run_id AND signal_row.tradable = 1) LIMIT 1",
                (meta["trade_date"],)).fetchone()
            if prior is None and has_tradable:
                meta["is_decision"] = 1
    run_cols = ("run_id", "trade_date", "created_at", "signal_version", "data_snapshot_id",
                "data_version_tag", "data_source", "is_realtime", "universe_size", "row_count",
                "pool_intent_count",
                "fingerprint", "config_fingerprint", "as_of_policy",
                "universe_filter", "universe_filter_json", "note",
                "backfill", "snapshot_version", "is_decision",
                "tradable_count", "no_data_ratio", "quote_has_trade_date", "run_status",
                "decision_mode", "is_shadow", "shadow_of", "filter_counts_json",
                "filter_dropped_json", "pool_remaining", "pool_thin",
                "filter_selected_count", "filter_rules_active",
                "selection_rule", "filter_skipped_json")
    conn.execute(
        "INSERT INTO signal_run (%s) VALUES (%s)" % (", ".join(run_cols),
                                                     ", ".join("?" * len(run_cols))),
        tuple(meta.get(c) for c in run_cols))

    cols = list(ROW_BASE_COLUMNS) + [s for s in fl.factor_columns() if s not in ROW_BASE_COLUMNS]
    placeholders = ", ".join("?" * len(cols))
    sql = "INSERT INTO signal_row (%s) VALUES (%s)" % (", ".join(cols), placeholders)
    conn.executemany(sql, [tuple(row.get(c) for c in cols) for row in rows])

    conn.executemany(
        "INSERT INTO signal_factor_value (run_id, trade_date, code, factor, factor_label, "
        "raw_value, score, weight, is_hit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [(f["run_id"], f["trade_date"], f["code"], f["factor"], f["factor_label"],
          f["raw_value"], f["score"], f["weight"], f["is_hit"]) for f in factor_rows])
    conn.commit()
    return str(meta["run_id"]), False


def save_quotes(conn: sqlite3.Connection, trade_date: str, qset, *,
                run_id: str = "", source: str = "",
                created_at: Optional[str] = None) -> int:
    """把「当日那一根」K 线落进 signal_quote（全池），返回写入行数。

    只落 `bar.date == trade_date` 的那一根 —— 理由见 signal_schema.sql 表 4 注释：
    成交只需要「那一天的 open」，落 120 天历史会让库膨胀几十倍。

    同一天重跑信号：后写覆盖先写（ON CONFLICT DO UPDATE），不产生重复行。
    某只票当天没有 K 线（停牌 / 未取到）就跳过它，不用空值盖掉已有的好数据。
    """
    day = str(trade_date)
    now = created_at or dt.datetime.now().replace(microsecond=0).isoformat()
    src = str(source or getattr(qset, "origin", "") or getattr(qset, "source", "") or "")
    rid = str(run_id or "")
    rows = []
    for code, bars in (getattr(qset, "bars", None) or {}).items():
        hit = None
        for b in bars or []:
            if str(getattr(b, "date", "")) == day:
                hit = b                      # 取最后一根同日的（正常只有一根）
        if hit is None:
            continue
        rows.append((day, str(code), getattr(hit, "name", "") or "",
                     float(hit.open), float(hit.high), float(hit.low), float(hit.close),
                     float(hit.volume or 0.0), float(hit.amount or 0.0), rid, src, now))
    if not rows:
        return 0
    conn.executemany(
        "INSERT INTO signal_quote (%s) VALUES (%s) "
        "ON CONFLICT (trade_date, code) DO UPDATE SET "
        "name=excluded.name, open=excluded.open, high=excluded.high, low=excluded.low, "
        "close=excluded.close, volume=excluded.volume, amount=excluded.amount, "
        "run_id=excluded.run_id, source=excluded.source, created_at=excluded.created_at"
        % (", ".join(QUOTE_COLUMNS), ", ".join("?" * len(QUOTE_COLUMNS))),
        rows)
    conn.commit()
    return len(rows)


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def quote_row(conn: sqlite3.Connection, trade_date: str, code: str) -> Optional[sqlite3.Row]:
    """取某票某日的行情快照；没有就 None（**不是错误** —— 停牌、未取数都会是 None）。"""
    return conn.execute(
        "SELECT * FROM signal_quote WHERE trade_date = ? AND code = ?",
        (str(trade_date), str(code))).fetchone()


def quotes_on(conn: sqlite3.Connection, trade_date: str) -> Dict[str, sqlite3.Row]:
    """取某日全池行情快照，返回 {code: row}。"""
    return {str(r["code"]): r for r in conn.execute(
        "SELECT * FROM signal_quote WHERE trade_date = ?", (str(trade_date),))}


def quote_days(conn: sqlite3.Connection) -> List[str]:
    """库里已有行情快照的日期（升序）。"""
    return [str(r[0]) for r in conn.execute(
        "SELECT DISTINCT trade_date FROM signal_quote ORDER BY trade_date")]


def _not_data_gap(conn: sqlite3.Connection) -> str:
    """SQL 片段：排除 data_gap 空壳 run（老库没有 run_status 列时返回空串）。

    2026-11-04 P0：空壳 run（tradable=0）在 decision 缺席时会从「回退排序」被选中，
    于是 latest_run 一直吐出 278 行 close 全空的名单。排除它才是真正止血。
    """
    try:
        cols = table_columns(conn, "signal_run")
    except sqlite3.Error:
        return ""
    parts = []
    if "run_status" in cols:
        parts.append("run_status IS NULL OR run_status <> 'data_gap'")
    # 【2026-11-05】影子 run（top10 只记录不决策）绝不参与 latest_run 的任何回退分支，
    # 否则决策 run 缺席时会把影子 top10 当成当日名单。老库无此列时跳过。
    if "is_shadow" in cols:
        parts.append("is_shadow IS NULL OR is_shadow = 0")
    if not parts:
        return ""
    return " AND (" + ") AND (".join(parts) + ")"


def latest_run(conn: sqlite3.Connection, trade_date: Optional[str] = None) -> Optional[sqlite3.Row]:
    """取某交易日的**决策版本**信号名单。

    2026-10-27 起：同一天可能有多份 run（真实盘后 / 降级缓存 / 事后补跑 /
    不同池的重跑）。`save_run` 把「第一份真实行情且非补跑」的 run 标成
    is_decision=1；本函数优先返回它，降级/补跑不再覆盖当日决策。
    2026-11-04 起：**data_gap（tradable=0 的空壳 run）在所有分支都被排除** ——
    没有可交易行就不是一份能用的名单，宁可返回 None 让下游判红。
    老库没有 decision 标记时，回退「is_realtime DESC, created_at DESC」——
    至少不让 local-cache 盖掉当天的真实行情。
    """
    skip = _not_data_gap(conn)
    try:
        if trade_date:
            row = conn.execute(
                "SELECT * FROM signal_run WHERE trade_date = ? AND is_decision = 1" + skip +
                " ORDER BY created_at DESC LIMIT 1", (str(trade_date),)).fetchone()
            if row is not None:
                return row
            return conn.execute(
                "SELECT * FROM signal_run WHERE trade_date = ?" + skip +
                " ORDER BY is_realtime DESC, created_at DESC LIMIT 1",
                (str(trade_date),)).fetchone()
        row = conn.execute(
            "SELECT * FROM signal_run WHERE is_decision = 1" + skip +
            " ORDER BY trade_date DESC, created_at DESC LIMIT 1").fetchone()
        if row is not None:
            return row
    except sqlite3.OperationalError:          # 老库还没迁移 is_decision：走旧排序
        pass
    if trade_date:
        return conn.execute(
            "SELECT * FROM signal_run WHERE trade_date = ?" + skip +
            " ORDER BY is_realtime DESC, created_at DESC LIMIT 1",
            (str(trade_date),)).fetchone()
    return conn.execute(
        "SELECT * FROM signal_run ORDER BY trade_date DESC, is_realtime DESC, "
        "created_at DESC LIMIT 1").fetchone()


def shadow_run(conn: sqlite3.Connection, trade_date: str) -> Optional[sqlite3.Row]:
    """取某日最新一条影子 run（is_shadow=1）；没有就返回 None。

    accuracy/forward 报告用它独立读取冻结的 top10 结果 —— 影子只被读取，
    永远不参与决策，也不进决策模式的收益汇总。
    """
    try:
        return conn.execute(
            "SELECT * FROM signal_run WHERE trade_date = ? AND is_shadow = 1 "
            "ORDER BY created_at DESC LIMIT 1", (str(trade_date),)).fetchone()
    except sqlite3.OperationalError:
        return None


def mark_data_gap(conn: sqlite3.Connection, run_id: str, reason: str = "") -> bool:
    """把一条空壳/断供 run 显式标成 data_gap（2026-11-04 P0 的存量处置入口）。

    只改标记列（run_status / is_decision / note）与有效性元数据，**不动名单行**：
      · run_status='data_gap' ⇒ latest_run 在所有分支都不再选它；
      · is_decision=0 ⇒ 不再占当日决策位（次日正常跑能拿到位置）；
      · tradable_count / no_data_ratio / quote_has_trade_date 按库里实际行数回填，
        避免「标记说空壳、元数据却说有票」这种自相矛盾。
    返回 False 表示 run_id 不存在。调用方必须先做一致性备份（VACUUM INTO）。
    """
    row = conn.execute("SELECT note FROM signal_run WHERE run_id = ?", (str(run_id),)).fetchone()
    if row is None:
        return False
    agg = conn.execute(
        "SELECT COUNT(*) AS n, "
        "SUM(CASE WHEN tradable = 1 THEN 1 ELSE 0 END) AS t, "
        "SUM(CASE WHEN untradable_code = 'NO_DATA' THEN 1 ELSE 0 END) AS nd, "
        "SUM(CASE WHEN close IS NOT NULL THEN 1 ELSE 0 END) AS qc "
        "FROM signal_row WHERE run_id = ?", (str(run_id),)).fetchone()
    n = int(agg[0] or 0)
    old = str(row[0] or "")
    tag = "run_status=data_gap" + ("：" + str(reason) if reason else "")
    note = old if tag in old else ((old + "；" if old else "") + tag)
    conn.execute(
        "UPDATE signal_run SET run_status = 'data_gap', is_decision = 0, note = ?, "
        "tradable_count = ?, no_data_ratio = ?, quote_has_trade_date = ? WHERE run_id = ?",
        (note, int(agg[1] or 0), (round(int(agg[2] or 0) / float(n), 6) if n else 1.0),
         1 if int(agg[3] or 0) else 0, str(run_id)))
    conn.commit()
    return True


def run_rows(conn: sqlite3.Connection, run_id: str, limit: Optional[int] = None) -> List[sqlite3.Row]:
    sql = ("SELECT * FROM signal_row WHERE run_id = ? "
           "ORDER BY (rank IS NULL), rank, code")
    if limit:
        sql += " LIMIT %d" % int(limit)
    return conn.execute(sql, (str(run_id),)).fetchall()


def run_factor_values(conn: sqlite3.Connection, run_id: str) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM signal_factor_value WHERE run_id = ? ORDER BY code, factor",
        (str(run_id),)).fetchall()


def recent_runs(conn: sqlite3.Connection, limit: int = 10) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM signal_run ORDER BY trade_date DESC, created_at DESC LIMIT ?",
        (int(limit),)).fetchall()


def run_rows_by_date(conn: sqlite3.Connection,
                     trade_date: str) -> List[sqlite3.Row]:
    """某交易日的全部信号运行记录（监控层对账用）。"""
    return conn.execute(
        "SELECT * FROM signal_run WHERE trade_date = ? ORDER BY created_at",
        (str(trade_date),)).fetchall()


def run_by_id(conn: sqlite3.Connection, run_id: str) -> Optional[sqlite3.Row]:
    """按 run_id 精确查一条信号运行记录（监控层对账用）。"""
    return conn.execute(
        "SELECT * FROM signal_run WHERE run_id = ?", (str(run_id),)).fetchone()


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
