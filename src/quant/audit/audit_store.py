# -*- coding: utf-8 -*-
"""审计账本 · 落库与查询。

本文件只有**一个写入口**：append(event_type, run_id, payload)。
全项目写审计账本都只能走它，没有第二个函数能往 audit_event 里写。

append-only 是怎么保证的（三道，缺一道都不算）：
  1. 本文件**不提供任何** UPDATE / DELETE / REPLACE 审计事件的函数 —— 想改也
     没有 API 可调；
  2. 每次写入都是一个独立事务（`with conn:`），提交成功才返回 seq；
  3. seq 由 SQLite 的 AUTOINCREMENT 生成，调用方不能指定，也就没法用「写一条
     同号事件把旧的顶掉」这种方式篡改。
三道的意图是一样的：**账本只能往后加，不能往回改**。这是「事后能从账本重建出
当时的账户」这句话成立的前提；只要允许改一行，重建出来的东西就不再可信。

写入侧的校验（宁可当场报错，也不让脏数据进账本）：
  · event_type 必须是 audit_env.EVENT_TYPES 里登记过的类型；
  · payload 必须能被 JSON 序列化（不是「大概能」，是当场 json.dumps 试一次）。
"""

from __future__ import annotations

import datetime as dt
import json
import os
import sqlite3
from typing import Dict, List, Optional, Sequence

import audit_env
from quant.core import timefmt as _tf  # noqa: E402  时间戳唯一口径

EVENT_COLUMNS = ("seq", "ts", "event_type", "run_id", "payload")

VERIFY_COLUMNS = (
    "run_id", "verified_at", "audit_version", "event_count", "passed",
    "fail_count", "replayed_cash", "end_cash", "checks_json", "detail",
)

_UTC = dt.timezone.utc


class AuditError(Exception):
    """审计账本层业务异常。"""


# ---------------------------------------------------------------------------
# 连接与建表
# ---------------------------------------------------------------------------
def connect(db_path: str) -> sqlite3.Connection:
    folder = os.path.dirname(os.path.abspath(db_path))
    if folder:
        os.makedirs(folder, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_schema(conn: sqlite3.Connection) -> str:
    """建 audit_* 两张表（幂等）。返回用到的 SQL 文件路径。"""
    path = str(audit_env.SCHEMA_FILE)
    if not os.path.isfile(path):
        raise FileNotFoundError("找不到建表 SQL：%s" % path)
    with open(path, encoding="utf-8") as fh:
        sql = fh.read()
    conn.executescript(sql)
    conn.commit()
    # 第六批（参数管控）：账本要能记 PARAM_CHANGE。老库的 CHECK 枚举里没有这一类，
    # 由参数管控层做一次「只加宽枚举、逐行原样搬运、搬完逐行比对」的升级（幂等）。
    # 放在这里是为了「任何一层建审计表时都顺手升级」，不必依赖谁先跑。
    try:
        from quant.core import param_guard as _pg
    except ImportError:                     # 参数管控层不可用不影响审计本层建表
        return path
    _pg.widen_audit_event_enum(conn)
    return path


def table_columns(conn: sqlite3.Connection, table: str) -> List[str]:
    return [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]


def now_iso_utc() -> str:
    """时间戳（默认 +08:00，形如 2026-10-16T15:12:33+08:00）。

    【名字是历史遗留，2026-10-26 巡检 #16】原来返回 UTC（+00:00），而库里另外
    9 张表写的是 +08:00 —— 同一个库两种偏移，字符串前 19 位一样、实际差 8 小时，
    ORDER BY 一排序就错，而且不报任何错。现已统一走 `quant.core.timefmt`
    （唯一口径 +08:00）。函数名保留是因为外部引用点多，改名收益抵不上风险；
    但它**不再返回 UTC**，谁按 UTC 做减法都会算错，故这里写明。
    """
    return _tf.now_iso()


# ---------------------------------------------------------------------------
# 写：唯一入口
# ---------------------------------------------------------------------------
def append(event_type: str, run_id: str, payload: Dict,
           conn: Optional[sqlite3.Connection] = None,
           db: Optional[str] = None) -> int:
    """往审计账本追加一条事件，返回它的全局顺序号 seq。

    这是本层**唯一**的写入口。签名按规格就是 append(event_type, run_id, payload)；
    后两个关键字参数只是「用哪个连接 / 哪个库」的落脚点，不影响语义：

        conn  给了就用这个连接（调用方自己管开关），没给就临时开一个（用 db，
              db 也没给就用项目默认库），写完自己提交、自己关。

    单事务：整个 INSERT 在 `with conn:` 里完成，成功才返回 seq，失败整条回滚。
    类型不对 / payload 不能 JSON 序列化 → 当场抛 AuditError，不进账本。
    """
    et = str(event_type or "").strip().upper()
    if et not in audit_env.EVENT_TYPES:
        raise AuditError(
            "未登记的事件类型：%r（可用：%s）"
            % (event_type, "、".join(audit_env.EVENT_TYPES)))
    rid = str(run_id or "").strip()
    if not rid:
        raise AuditError("run_id 不能为空：审计事件必须能追溯到某一次运行。")
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        raise AuditError("payload 必须是字典（出参 JSON 对象），收到 %s"
                         % type(payload).__name__)
    try:
        text = json.dumps(payload, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        raise AuditError("payload 不能序列化成 JSON：%s" % exc) from exc

    own = conn is None
    use = conn if conn is not None else connect(db or str(
        audit_env.PROJECT_ROOT / audit_env.DEFAULT_DB_REL))
    try:
        with use:                      # 单事务：提交或整条回滚
            cur = use.execute(
                "INSERT INTO audit_event (ts, event_type, run_id, payload) "
                "VALUES (?, ?, ?, ?)",
                (now_iso_utc(), et, rid, text))
        return int(cur.lastrowid)
    finally:
        if own:
            use.close()


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def read_events(conn: sqlite3.Connection,
                run_id: Optional[str] = None) -> List[dict]:
    """按 seq 升序读事件。给 run_id 就只读这一次运行的。

    payload 在这里**不做**解析（解析失败要能单独报出来，所以留给校验环节），
    返回的是 sqlite3.Row 转成的普通字典。
    """
    if run_id:
        rows = conn.execute(
            "SELECT seq, ts, event_type, run_id, payload FROM audit_event "
            "WHERE run_id = ? ORDER BY seq", (str(run_id),)).fetchall()
    else:
        rows = conn.execute(
            "SELECT seq, ts, event_type, run_id, payload FROM audit_event "
            "ORDER BY seq").fetchall()
    return [dict(r) for r in rows]


def parse_payload(row: Dict) -> Dict:
    """把一行的 payload 文本解析成字典；解析不了抛 AuditError（带 seq）。"""
    try:
        got = json.loads(row["payload"])
    except (TypeError, ValueError) as exc:
        raise AuditError("审计第 %s 条事件（%s）的 payload 不是合法 JSON：%s"
                         % (row.get("seq"), row.get("event_type"), exc)) from exc
    if not isinstance(got, dict):
        raise AuditError("审计第 %s 条事件的 payload 不是 JSON 对象（是 %s）"
                         % (row.get("seq"), type(got).__name__))
    return got


def has_run(conn: sqlite3.Connection, run_id: str) -> bool:
    return conn.execute("SELECT 1 FROM audit_event WHERE run_id = ? LIMIT 1",
                        (str(run_id),)).fetchone() is not None


def run_ids(conn: sqlite3.Connection) -> List[str]:
    rows = conn.execute(
        "SELECT run_id, MIN(seq) AS s FROM audit_event GROUP BY run_id "
        "ORDER BY s").fetchall()
    return [str(r["run_id"]) for r in rows]


def count_events(conn: sqlite3.Connection, run_id: Optional[str] = None) -> int:
    if run_id:
        return int(conn.execute(
            "SELECT COUNT(*) FROM audit_event WHERE run_id = ?",
            (str(run_id),)).fetchone()[0])
    return int(conn.execute("SELECT COUNT(*) FROM audit_event").fetchone()[0])


def count_by_type(conn: sqlite3.Connection,
                  run_id: Optional[str] = None) -> Dict[str, int]:
    if run_id:
        rows = conn.execute(
            "SELECT event_type, COUNT(*) AS n FROM audit_event "
            "WHERE run_id = ? GROUP BY event_type", (str(run_id),))
    else:
        rows = conn.execute(
            "SELECT event_type, COUNT(*) AS n FROM audit_event "
            "GROUP BY event_type")
    return {str(r["event_type"]): int(r["n"]) for r in rows}


def find_illegal_transitions(conn: sqlite3.Connection) -> List[dict]:
    """查出全部「非法迁移」审计痕（RISK_ACTION + payload.type=ILLEGAL_TRANSITION）。

    给人工核对与自检用：这类事件不参与任何账目重放，只是留痕。
    """
    out = []
    for r in conn.execute(
            "SELECT seq, ts, run_id, payload FROM audit_event "
            "WHERE event_type = 'RISK_ACTION' ORDER BY seq"):
        try:
            p = json.loads(r["payload"])
        except (TypeError, ValueError):
            continue
        if isinstance(p, dict) and p.get("type") == "ILLEGAL_TRANSITION":
            out.append({"seq": int(r["seq"]), "ts": str(r["ts"]),
                        "run_id": str(r["run_id"]), "payload": p})
    return out


# ---------------------------------------------------------------------------
# 写 / 读：校验结论（audit_verify）
# ---------------------------------------------------------------------------
def record_verify(conn: sqlite3.Connection, meta: Dict) -> None:
    """写一次「账实一致校验」结论。同一个 run 重跑校验会用新结论覆盖旧结论。

    与 audit_event 不同，这张表存的是**结论**而不是事实流水，所以允许覆写；
    audit_event 那边依然是严格 append-only。
    """
    conn.execute(
        "INSERT OR REPLACE INTO audit_verify (%s) VALUES (%s)"
        % (", ".join(VERIFY_COLUMNS), ", ".join("?" * len(VERIFY_COLUMNS))),
        tuple(meta.get(c) for c in VERIFY_COLUMNS))
    conn.commit()


def latest_verify(conn: sqlite3.Connection,
                  run_id: Optional[str] = None) -> Optional[sqlite3.Row]:
    if run_id:
        return conn.execute("SELECT * FROM audit_verify WHERE run_id = ?",
                            (str(run_id),)).fetchone()
    return conn.execute(
        "SELECT * FROM audit_verify ORDER BY verified_at DESC, run_id DESC "
        "LIMIT 1").fetchone()


def recent_verifies(conn: sqlite3.Connection,
                    limit: int = 10) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM audit_verify ORDER BY verified_at DESC, run_id DESC "
        "LIMIT ?", (int(limit),)))


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])


def table_names(conn: sqlite3.Connection) -> Sequence[str]:
    return [str(r[0]) for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
