# -*- coding: utf-8 -*-
"""订单状态机 · 守卫（第二批）。

一句话：**订单只能按三条既定路线往前走，别的走法一律当场拦下并留痕。**

    合法迁移表（唯一事实，就写在下面的 LEGAL_TRANSITIONS 里）
    --------------------------------------------------------
        PENDING → FILLED      下单后被撮合成交
        PENDING → CANCELLED   下单后被撤销
        PENDING → REJECTED    下单后被拒（例如现金不足、无持仓）

    其余一切迁移都非法，包括
      · 终态再迁移：FILLED → REJECTED、REJECTED → CANCELLED、CANCELLED → FILLED …
      · 同态重复写：FILLED → FILLED、PENDING → PENDING
        （同态在语义上是「重复记账」。第一批的账本重放已经吃过这个亏：
          同一笔成交记两遍，现金就会被扣两次 —— 所以这里直接判非法。）
      · 没下单就成交：不存在的订单 → FILLED

为什么要单独搞一个表和一个入口
------------------------------
「同一件事在两个地方维护」是这个项目反复踩的坑。订单状态此前根本没落库，
谁想改都不留痕。现在收敛成一条：
    **改订单状态只有 set_order_status() 一条路。**
它每次都必须先查当前态 → 查合法迁移表 → 不合法就留一条审计痕再把异常抛出去。
留痕（而不是悄悄忽略）是关键：忽略掉的话，重复成交会在别处变成「钱多扣了一次」
这种更远、更难查的错。

与第一批审计账本的分工
----------------------
· 审计账本是「发生了什么」的**事实流水**（append-only，谁都改不了）；
· 本模块是「不许发生什么」的**守卫**（拦下来，并往账本里记一条 `RISK_ACTION`）。
非法迁移的痕迹走 audit_store.append()，payload.type = 'ILLEGAL_TRANSITION'，
可以用 `python qs.py audit --action illegal` 查出来。

本批**不动**跨计划资金台账（portfolio_core.py 一字未改，自检 B10 用文件指纹钉着）。
"""

from __future__ import annotations

import datetime as dt
import os
import sqlite3
import sys
from typing import Dict, List, Optional

# 审计账本层的目录：非法迁移要往账本里写痕（第一批的 audit_store.append）。
# 这里自己挂 sys.path 而**不去改 portfolio_env**：本批的红线是「跨计划资金台账
# 逻辑保持原样」，能少碰一个既有文件就少碰一个。
_AUDIT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                          "audit")
if _AUDIT_DIR not in sys.path:
    sys.path.insert(0, _AUDIT_DIR)

import portfolio_env
import audit_store as astore
from quant.core import timefmt as _tf  # noqa: E402  时间戳唯一口径

# ---------------------------------------------------------------------------
# 合法迁移表 —— 全项目唯一一处（自检 B1 守着「只有一处」）
# ---------------------------------------------------------------------------
STATUS_PENDING = "PENDING"
STATUS_FILLED = "FILLED"
STATUS_CANCELLED = "CANCELLED"
STATUS_REJECTED = "REJECTED"

STATUSES = (STATUS_PENDING, STATUS_FILLED, STATUS_CANCELLED, STATUS_REJECTED)

# 终态：进去就出不来
TERMINAL_STATUSES = (STATUS_FILLED, STATUS_CANCELLED, STATUS_REJECTED)

LEGAL_TRANSITIONS: Dict[str, frozenset] = {
    STATUS_PENDING: frozenset({STATUS_FILLED, STATUS_CANCELLED, STATUS_REJECTED}),
    STATUS_FILLED: frozenset(),
    STATUS_CANCELLED: frozenset(),
    STATUS_REJECTED: frozenset(),
}

SCHEMA_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                           "order_state_schema.sql")

_UTC = dt.timezone.utc


class OrderStateError(Exception):
    """订单状态机层的通用异常。"""


class IllegalTransitionError(OrderStateError):
    """非法状态迁移。抛之前一定已经写好了审计痕。"""

    def __init__(self, order_key: str, frm: Optional[str], to: str, why: str):
        self.order_key = str(order_key)
        self.frm = frm
        self.to = str(to)
        self.why = why
        super().__init__(
            "订单 %s 的状态迁移 %s → %s 非法：%s（已记一条 ILLEGAL_TRANSITION 审计痕）"
            % (self.order_key, frm if frm is not None else "（不存在）", self.to, why))


# ---------------------------------------------------------------------------
# 建表 / 连接
# ---------------------------------------------------------------------------
def init_schema(conn: sqlite3.Connection) -> str:
    if not os.path.isfile(SCHEMA_FILE):
        raise FileNotFoundError("找不到建表 SQL：%s" % SCHEMA_FILE)
    with open(SCHEMA_FILE, encoding="utf-8") as fh:
        conn.executescript(fh.read())
    conn.commit()
    return SCHEMA_FILE


def now_iso_utc() -> str:
    """时间戳（+08:00）。名字里的 utc 是历史遗留，见 quant.core.timefmt。"""
    return _tf.now_iso()


def order_key(plan_id: str, code: str, side: str) -> str:
    """订单唯一键：plan_id|code|side（与 portfolio_order 的 UNIQUE 约束同一口径）。"""
    return "%s|%s|%s" % (str(plan_id), str(code), str(side).lower())


def split_key(key: str):
    """把 order_key 拆回 (plan_id, code, side)；缺哪段就给空串。

    ⚠️ 曾经在这里写错过一次：判断「有没有第三段」时用了 `count('|') >= 3`，
    而 `a|b|c` 只有 2 个竖线，于是 side 被当成空串写库，撞上
    `side IN ('buy','sell')` 的 CHECK 约束（自检 B4/B5 当场抓出来）。
    正确判据是：第 N 段的索引为 N-1，只要 count >= N-1 就取得到。
    """
    parts = str(key).split("|")
    plan = parts[0] if len(parts) >= 1 else ""
    code = parts[1] if len(parts) >= 2 else ""
    side = parts[2] if len(parts) >= 3 else ""
    return plan, code, side


# ---------------------------------------------------------------------------
# 读
# ---------------------------------------------------------------------------
def get_status(conn: sqlite3.Connection, key: str) -> Optional[str]:
    row = conn.execute("SELECT status FROM order_status WHERE order_key = ?",
                       (str(key),)).fetchone()
    return None if row is None else str(row["status"] if isinstance(row, sqlite3.Row)
                                        else row[0])


def get_row(conn: sqlite3.Connection, key: str):
    return conn.execute("SELECT * FROM order_status WHERE order_key = ?",
                        (str(key),)).fetchone()


def list_by_status(conn: sqlite3.Connection, status: str) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM order_status WHERE status = ? ORDER BY order_key",
        (str(status).upper(),)))


def count_by_status(conn: sqlite3.Connection) -> Dict[str, int]:
    return {str(r["status"]): int(r["n"]) for r in conn.execute(
        "SELECT status, COUNT(*) AS n FROM order_status GROUP BY status")}


def is_legal(frm: Optional[str], to: str) -> bool:
    """查合法迁移表。不存在（None）只允许「首次记为 PENDING」。"""
    to = str(to).upper()
    if frm is None:
        return to == STATUS_PENDING
    return to in LEGAL_TRANSITIONS.get(str(frm).upper(), frozenset())


# ---------------------------------------------------------------------------
# 写：唯一入口
# ---------------------------------------------------------------------------
def _write_status(conn: sqlite3.Connection, key: str, to: str, *,
                  expect_frm: Optional[str]) -> None:
    """对 order_status 的唯一 UPDATE（自检 B9 数「写入点」就以这里为准）。

    expect_frm 给定时只从该态迁出（并发下被人抢跑就改不到，写不进去等于失败）；
    为 None 时直接覆盖（仅 sync_replay_status 的终态覆盖走这条路）。
    """
    sql = ("UPDATE order_status SET status = ?, updated_at = ?, "
           "revision = revision + 1 WHERE order_key = ?")
    args = [to, now_iso_utc(), key]
    if expect_frm is not None:
        sql += " AND status = ?"
        args.append(expect_frm)
    cur = conn.execute(sql, args)
    if cur.rowcount != 1:
        raise OrderStateError("order_status 写入落空（order_key=%s）——状态可能已被并发改走" % key)


def set_order_status(conn: sqlite3.Connection, key: str, new_status: str, *,
                     plan_id: Optional[str] = None, code: Optional[str] = None,
                     side: Optional[str] = None, reason: str = "",
                     run_id: Optional[str] = None) -> str:
    """**订单状态的唯一写入口。**

    调用顺序（一步都不能省）：
      1. 先查当前态；
      2. 查合法迁移表；
      3. 不合法 → 往审计账本写一条 RISK_ACTION / ILLEGAL_TRANSITION，
         然后抛 IllegalTransitionError（**先留痕再抛**，不能悄悄忽略）；
      4. 合法 → 单事务更新 order_status。

    首次登记一笔新订单：用 new_status='PENDING' 调用即可（表里没有就建）。
    除 PENDING 外的任何首次状态都不允许 —— 那等于「没下单就成交」。

    run_id：关联到哪一次运行。不填时用 "orderstate:<plan_id>"，保证审计事件
    永远能追溯到一份组合计划（不允许留一条查不到来源的痕）。
    """
    key = str(key or "").strip()
    if not key:
        raise OrderStateError("order_key 不能为空。")
    to = str(new_status or "").strip().upper()
    if to not in STATUSES:
        raise OrderStateError("未登记的状态：%r（可用：%s）" % (new_status, "、".join(STATUSES)))

    row = get_row(conn, key)
    frm = str(row["status"]) if row is not None else None

    if not is_legal(frm, to):
        why = _why(frm, to)
        k_plan, k_code, k_side = split_key(key)
        if row is None:
            plan_id = plan_id or k_plan
            code = code or k_code
            side = side or k_side
        else:
            plan_id = plan_id or str(row["plan_id"])
            code = code or str(row["code"])
            side = side or str(row["side"])
        _trace_illegal(conn, key, frm, to, why, plan_id, code, side, reason, run_id)
        raise IllegalTransitionError(key, frm, to, why)

    if row is None:
        # 首次登记：建一行 PENDING（revision=0，代表「刚下单、还没迁移过」）
        k_plan, k_code, k_side = split_key(key)
        with conn:
            conn.execute(
                "INSERT INTO order_status (order_key, plan_id, code, side, status, "
                "updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, 0)",
                (key, str(plan_id or k_plan), str(code or k_code),
                 str(side or k_side).lower(), STATUS_PENDING, now_iso_utc()))
        return STATUS_PENDING

    with conn:
        _write_status(conn, key, to, expect_frm=frm)
    return to


def sync_replay_status(conn: sqlite3.Connection, key: str, to_status: str, *,
                       plan_id: Optional[str] = None, code: Optional[str] = None,
                       side: Optional[str] = None, reason: str = "",
                       run_id: Optional[str] = None) -> str:
    """**模拟重放专用**的订单状态同步（任务卡 103 活2 接线）。

    与 set_order_status 的分工：
      · set_order_status：交互/守卫语义 —— 非法迁移一律拦截留痕再抛；
      · sync_replay_status：重放幂等语义 —— 同一 run 重跑（Q19 幂等路径）时
        订单还是同一批、order_key 相同，必须能对上账，不能把重跑搞挂：

          当前态 == 目标态        → no-op（同输入重跑，结果不变，不算重复记账——
                                    账本事件由 _append_missing_events 按 id 补齐）；
          当前态是终态 ≠ 目标态   → 行情回补后重放结论变了：覆盖终态（revision+1），
                                    并往审计账本写 RISK_ACTION/REPLAY_OVERWRITE 痕。
                                    order_status 是「运行期状态表」，不是 append-only
                                    账本（audit_event 才是），覆盖必须留痕可查；
          其余（None→PENDING、PENDING→终态）→ 走 set_order_status 原路（含全部守卫）。

    只允许模拟重放（simulation_core）调用；业务侧仍一律 set_order_status。
    """
    key = str(key or "").strip()
    to = str(to_status or "").strip().upper()
    if not key:
        raise OrderStateError("order_key 不能为空。")
    if to not in STATUSES:
        raise OrderStateError("未登记的状态：%r（可用：%s）" % (to_status, "、".join(STATUSES)))

    row = get_row(conn, key)
    frm = str(row["status"]) if row is not None else None
    if frm == to:
        return frm
    if frm is not None and frm in TERMINAL_STATUSES:
        # 终态覆盖：留痕（账本 append-only 契约不动，这里只是记一条新事实）
        k_plan, k_code, k_side = split_key(key)
        astore.append("RISK_ACTION", run_id or ("orderstate:%s" % (plan_id or k_plan)), {
            "type": "REPLAY_OVERWRITE",
            "order_key": str(key), "plan_id": str(plan_id or k_plan),
            "code": str(code or k_code), "side": str(side or k_side),
            "from": frm, "to": to, "reason": str(reason or ""),
            "why": "模拟重放结论与既有终态不一致（行情回补/数据修订后），按最新重放覆盖",
        }, conn=conn)
        with conn:
            _write_status(conn, key, to, expect_frm=None)
        return to
    return set_order_status(conn, key, to, plan_id=plan_id, code=code, side=side,
                            reason=reason, run_id=run_id)


def _why(frm: Optional[str], to: str) -> str:
    if frm is None:
        return "订单还不存在，第一条记录只能是 PENDING（不能凭空变成 %s）" % to
    if frm == to:
        return "同态重复写（%s → %s）等于重复记账，会变成「同一笔算两次」" % (frm, to)
    if frm in TERMINAL_STATUSES:
        return "%s 是终态，进去就出不来" % frm
    return "合法迁移只有 PENDING → FILLED / CANCELLED / REJECTED"


def _trace_illegal(conn, key: str, frm: Optional[str], to: str, why: str,
                   plan_id: str, code: str, side: str, reason: str,
                   run_id: Optional[str]) -> None:
    """往第一批的审计账本写一条非法迁移痕。写不进去也不能把异常吞掉。"""
    payload = {
        "type": "ILLEGAL_TRANSITION",
        "order_key": str(key),
        "plan_id": str(plan_id or ""),
        "code": str(code or ""),
        "side": str(side or ""),
        "from": frm,                      # None = 订单不存在
        "to": str(to),
        "why": why,
        "reason": str(reason or ""),
        "legal_from_here": sorted(LEGAL_TRANSITIONS.get(str(frm or ""), frozenset())),
    }
    astore.append("RISK_ACTION", run_id or ("orderstate:%s" % (plan_id or key)),
                  payload, conn=conn)
