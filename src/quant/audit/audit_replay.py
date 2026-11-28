# -*- coding: utf-8 -*-
"""审计账本 · 重放器 + 账实一致六项自检。

一句话：**只拿审计账本，能不能把当时的账户一分一股地重新算出来？**

重放口径（照规格，写死在这里，别处不许再实现一遍）
--------------------------------------------------
  初始状态：cash = initial_cash（取自本次运行的 SNAPSHOT 事件）、持仓为空。
  然后按 seq 升序逐条应用事件：
    ORDER_FILL 买单：cash -= 成交额 + 手续费；持仓按加权成本累加
    ORDER_FILL 卖单：cash += 成交额 - 手续费；持仓递减，减到 0 移除
    其它事件（SIGNAL / ORDER_SUBMIT / ORDER_REJECT / RISK_ACTION / SNAPSHOT…）
    只留档，不驱动账目 —— 规格指定的唯一账目驱动就是 ORDER_FILL。

⚠️ 关于「手续费怎么算」（历史差异，2026-10-23 补印花税 / 2026-10-24 成本统一）
--------------------------------------------------------------------
规格写的是「买入 cash −= 成交额×(1+费率)、卖出 cash += 成交额×(1−费率−印花税0.05%)」，
这个写法隐含「手续费 = 成交额 × 费率、且卖出另收 0.05% 印花税」。

本系统模拟盘的现行口径（2026-10-24 起统一到终端 recSettle，纯百分比、无最低费）：

    单边佣金 = 成交额 × 0.00025               # 万2.5
    单边过户 = 成交额 × 0.00001               # 万0.1
    单边滑点 = 成交额 × 0.00050               # 5bp，未标定的保守估计（不进 param_guard）
    卖出印花税 = 成交额 × 0.0005              # 仅卖出侧
    往返合计 = 0.202%

历史差异说明：
  · 2026-10-23 之前卖出**不带印花税**（只扣佣金）——外部审计指出这使实现收益被系统性
    高估，已按规格补记。
  · 2026-10-24 之前是「佣金 max(成交额×万三, 5 元) + 卖出印花税、无过户、无滑点」，
    与终端结算口径对不上，已统一为上述 0.202% 全套。
重放始终按**账本里那一笔实收的 fee** 重算（fee 是发出事件时就写进 payload 的事实），
所以修正前的历史事件按旧费用、修正后的新事件按新费用，逐分对得上、互不干扰。

契约：**重放只认账本，不读 simulation_* 表。** simulation_* 只在「对答案」时读——
它是对照物，不是输入。这一点决定了“账实一致”这句话有没有意义。
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import audit_env
import audit_store as store

CASH_TOLERANCE = 1e-6          # 逐分比对：两边都四舍五入到分后再比
_SELL = "sell"


class AuditReplayError(Exception):
    """重放失败（事件自相矛盾：卖了没有的持仓、成交没有对应订单…）。"""


@dataclass
class ReplayResult:
    """从审计账本重建出来的账户与轨迹。"""

    run_id: str = ""
    initial_cash: float = 0.0
    cash: float = 0.0
    positions: Dict[str, int] = field(default_factory=dict)        # code -> 股数
    cost_value: Dict[str, float] = field(default_factory=dict)     # code -> 持仓成本额
    order_status: Dict[str, str] = field(default_factory=dict)     # order_id -> 终态
    submits: List[dict] = field(default_factory=list)
    fills: List[dict] = field(default_factory=list)
    rejects: List[dict] = field(default_factory=list)
    signals: List[dict] = field(default_factory=list)
    snapshots: List[dict] = field(default_factory=list)
    other: List[dict] = field(default_factory=list)
    event_count: int = 0

    def open_positions(self) -> Dict[str, int]:
        """只保留还有股数的持仓（重放终态口径，与 simulation_position 对齐）。"""
        return {c: int(q) for c, q in self.positions.items() if int(q) > 0}


# ---------------------------------------------------------------------------
# 重放
# ---------------------------------------------------------------------------
def replay(conn: sqlite3.Connection, run_id: str) -> ReplayResult:
    """按 seq 升序重放某一次运行的全部事件，返回重建出的账户。"""
    events = store.read_events(conn, run_id)
    if not events:
        raise AuditReplayError(
            "审计账本里没有 run_id=%s 的任何事件；无法重放。" % run_id)

    res = ReplayResult(run_id=str(run_id), event_count=len(events))
    seen_snapshot = False

    for row in events:
        payload = store.parse_payload(row)
        et = str(row["event_type"])

        if et == audit_env.EVENT_SNAPSHOT:
            res.snapshots.append(payload)
            # 首个 SNAPSHOT 定初始状态（cash=initial_cash、持仓空/给定）
            if not seen_snapshot and str(payload.get("kind") or "initial") == "initial":
                res.initial_cash = float(payload.get("initial_cash") or 0.0)
                res.cash = float(payload.get("cash", res.initial_cash))
                for code, qty in (payload.get("positions") or {}).items():
                    res.positions[str(code)] = int(qty)
                seen_snapshot = True
            continue

        if et == audit_env.EVENT_SIGNAL:
            res.signals.append(payload)
            continue

        if et == audit_env.EVENT_ORDER_SUBMIT:
            oid = str(payload.get("order_id") or "")
            if not oid:
                raise AuditReplayError(
                    "第 %s 条 ORDER_SUBMIT 没有 order_id，重放无法追踪这笔单。"
                    % row["seq"])
            if res.order_status.get(oid) == "PENDING":
                raise AuditReplayError(
                    "第 %s 条：订单 %s 已处于 PENDING，又收到一次下单事件"
                    "（同态重复写）。" % (row["seq"], oid))
            res.order_status[oid] = "PENDING"
            res.submits.append(payload)
            continue

        if et == audit_env.EVENT_ORDER_FILL:
            _apply_fill(res, payload, row["seq"])
            continue

        if et == audit_env.EVENT_ORDER_REJECT:
            oid = str(payload.get("order_id") or "")
            _guard_terminal(res, oid, "REJECTED", row["seq"])
            res.order_status[oid] = "REJECTED"
            res.rejects.append(payload)
            continue

        if et == audit_env.EVENT_ORDER_CANCEL:
            oid = str(payload.get("order_id") or "")
            _guard_terminal(res, oid, "CANCELLED", row["seq"])
            res.order_status[oid] = "CANCELLED"
            continue

        # RISK_ACTION / POSITION_CHANGE / CASH_CHANGE：留档，不驱动账目
        res.other.append({"event_type": et, "seq": int(row["seq"]),
                          "ts": str(row["ts"]), "payload": payload})

    if not seen_snapshot:
        raise AuditReplayError(
            "run_id=%s 的事件流里没有初始 SNAPSHOT，起算现金无从确定。" % run_id)
    return res


def _guard_terminal(res: ReplayResult, order_id: str, want: str, seq) -> None:
    """终态类事件的前置检查：订单必须存在、且还在 PENDING。"""
    cur = res.order_status.get(order_id)
    if cur is None:
        raise AuditReplayError(
            "第 %s 条：订单 %s 还没有 ORDER_SUBMIT 就被置为 %s。"
            % (seq, order_id, want))
    if cur != "PENDING":
        raise AuditReplayError(
            "第 %s 条：订单 %s 当前是 %s（终态），又被置为 %s —— 终态不可再迁移。"
            % (seq, order_id, cur, want))


def _apply_fill(res: ReplayResult, payload: Dict, seq) -> None:
    """应用一笔成交：改现金、改持仓。金额与费用一律取事件里记的实际值。"""
    oid = str(payload.get("order_id") or "")
    code = str(payload.get("code") or "")
    side = str(payload.get("side") or "").strip().lower()
    qty = int(payload.get("shares") or 0)
    if not code or qty <= 0:
        raise AuditReplayError("第 %s 条成交缺 code / shares：%s"
                               % (seq, json.dumps(payload, ensure_ascii=False)))
    if side not in ("buy", _SELL):
        raise AuditReplayError("第 %s 条成交的 side 不合法：%r" % (seq, payload.get("side")))

    _guard_terminal(res, oid, "FILLED", seq)

    price = float(payload.get("price") or 0.0)
    # 金额：优先用事件里记的实际成交额（部分成交时它不等于 shares×price），
    # 记不到才回落到 shares×price。
    amount = payload.get("amount")
    amount = float(amount) if amount is not None else round(qty * price, 4)
    fee = float(payload.get("fee") or 0.0)

    if side == "buy":
        res.cash = res.cash - amount - fee
        old = int(res.positions.get(code, 0))
        res.positions[code] = old + qty
        res.cost_value[code] = float(res.cost_value.get(code, 0.0)) + amount + fee
    else:
        held = int(res.positions.get(code, 0))
        if held < qty:
            raise AuditReplayError(
                "第 %s 条：卖出 %s %d 股，但重放出的持仓只有 %d 股。"
                % (seq, code, qty, held))
        res.positions[code] = held - qty
        if res.positions[code] == 0:
            res.positions.pop(code, None)
            res.cost_value.pop(code, None)
        res.cash = res.cash + amount - fee

    res.order_status[oid] = "FILLED"
    res.fills.append(payload)


# ---------------------------------------------------------------------------
# 六项自检（口径源自研究线 paper/runner.py 的 run_verification，该仓 2026-10-22 已归档，
#           口径已固化在本文件，不再读外部实现：
#           返回 [(检查名, 是否通过, 详情)]，详情必须带实际数字，不接受「可能有问题」）
# ---------------------------------------------------------------------------
CHECK_CASH = "①重放现金 == end_cash"
CHECK_POSITIONS = "②逐只持仓数量一致"
CHECK_ORDERS = "③订单笔数一致"
CHECK_FILLS = "④成交笔数一致"
CHECK_SEQ = "⑤seq 无空洞"
CHECK_JSON = "⑥全部事件 JSON 可解析"

CHECK_NAMES = (CHECK_CASH, CHECK_POSITIONS, CHECK_ORDERS, CHECK_FILLS,
               CHECK_SEQ, CHECK_JSON)


def run_verification(conn: sqlite3.Connection, run_id: str,
                     expected: Optional[Dict] = None) -> List[Tuple[str, bool, str]]:
    """跑六项自检，返回 [(检查名, 是否通过, 详情)]。

    expected（可选）是对照源覆盖：{'end_cash':…, 'positions':{code:shares},
    'order_count':…, 'trade_count':…}。不给就从库里读
    （simulation_run / simulation_position / portfolio_order / simulation_trade）。
    两边都拿不到对照源 → 该项判**不通过**并写明「缺少对照源」，
    绝不当成通过（项目规矩：无样本不许算通过）。
    """
    expected = dict(expected or {})
    details: Dict[str, Tuple[bool, str]] = {}

    sim_row = None
    try:
        sim_row = conn.execute("SELECT * FROM simulation_run WHERE run_id = ?",
                               (str(run_id),)).fetchone()
    except sqlite3.OperationalError:
        sim_row = None

    replay_error = ""
    res: Optional[ReplayResult] = None
    try:
        res = replay(conn, run_id)
    except (AuditReplayError, store.AuditError) as exc:
        # 两种都要接住：事件自相矛盾（AuditReplayError），
        # 以及 payload 根本不是 JSON、解析都过不去（store.AuditError）。
        # 重放失败不等于「不用判了」——① ② 照样要报 FAIL 并带上原因。
        replay_error = str(exc)

    # ---- ① 重放现金 == end_cash ----
    end_cash = expected.get("end_cash")
    if end_cash is None and sim_row is not None:
        end_cash = float(sim_row["end_cash"])
    if res is None:
        details[CHECK_CASH] = (False, "重放未完成：%s" % replay_error)
    elif end_cash is None:
        details[CHECK_CASH] = (False, "缺少对照源：库里没有 simulation_run.end_cash，"
                                     "调用方也没给 expected['end_cash']")
    else:
        a = round(float(res.cash), 2)
        b = round(float(end_cash), 2)
        ok = abs(a - b) <= CASH_TOLERANCE
        details[CHECK_CASH] = (ok, "重放现金 %.2f vs 账上 end_cash %.2f（差 %.4f）"
                                   % (a, b, a - b))

    # ---- ② 逐只持仓数量一致 ----
    want_pos = expected.get("positions")
    if want_pos is None and sim_row is not None:
        try:
            want_pos = {str(r["code"]): int(r["shares"]) for r in conn.execute(
                "SELECT code, shares FROM simulation_position "
                "WHERE run_id = ? AND shares > 0", (str(run_id),))}
        except sqlite3.OperationalError:
            want_pos = None
    if res is None:
        details[CHECK_POSITIONS] = (False, "重放未完成：%s" % replay_error)
    elif want_pos is None:
        details[CHECK_POSITIONS] = (False, "缺少对照源：库里没有 simulation_position 记录，"
                                           "调用方也没给 expected['positions']")
    else:
        got = res.open_positions()
        want = {str(c): int(q) for c, q in want_pos.items() if int(q) > 0}
        ok = got == want
        details[CHECK_POSITIONS] = (
            ok, "重放 %s vs 账上 %s" % (_fmt_pos(got), _fmt_pos(want)))

    # ---- ③ 订单笔数一致 ----
    want_orders = expected.get("order_count")
    order_src = "expected"
    if want_orders is None and sim_row is not None:
        want_orders = _upstream_order_count(conn, sim_row)
        order_src = "组合层 portfolio_order（计划区间 %s ~ %s）" % (
            sim_row["start_date"], sim_row["end_date"])
    if res is None:
        details[CHECK_ORDERS] = (False, "重放未完成：%s" % replay_error)
    elif want_orders is None:
        details[CHECK_ORDERS] = (False, "缺少对照源：读不到组合层订单，"
                                        "调用方也没给 expected['order_count']")
    else:
        got = len(res.submits)
        ok = int(got) == int(want_orders)
        details[CHECK_ORDERS] = (
            ok, "ORDER_SUBMIT %d 笔 vs 对照 %d 笔（来源：%s）；"
                "其中成交 %d + 拒单 %d = %d"
                % (got, int(want_orders), order_src, len(res.fills),
                   len(res.rejects), len(res.fills) + len(res.rejects)))

    # ---- ④ 成交笔数一致 ----
    want_fills = expected.get("trade_count")
    fill_src = "expected"
    if want_fills is None and sim_row is not None:
        row = conn.execute("SELECT COUNT(*) FROM simulation_trade WHERE run_id = ?",
                           (str(run_id),)).fetchone()
        want_fills = int(row[0]) if row else None
        fill_src = "simulation_trade"
    if res is None:
        details[CHECK_FILLS] = (False, "重放未完成：%s" % replay_error)
    elif want_fills is None:
        details[CHECK_FILLS] = (False, "缺少对照源：读不到 simulation_trade，"
                                       "调用方也没给 expected['trade_count']")
    else:
        got = len(res.fills)
        extra = ""
        if sim_row is not None and sim_row["trade_count"] is not None:
            extra = "；simulation_run.trade_count=%d" % int(sim_row["trade_count"])
        ok = int(got) == int(want_fills)
        details[CHECK_FILLS] = (ok, "ORDER_FILL %d 笔 vs %d 笔（来源：%s）%s"
                                   % (got, int(want_fills), fill_src, extra))

    # ---- ⑤ seq 无空洞（全局：seq 是跨 run 的全局顺序号）----
    all_rows = store.read_events(conn)
    details[CHECK_SEQ] = _check_seq(all_rows)

    # ---- ⑥ 全部事件 JSON 可解析（全局）----
    details[CHECK_JSON] = _check_json(all_rows)

    return [(name, *details[name]) for name in CHECK_NAMES]


def _fmt_pos(pos: Dict[str, int]) -> str:
    if not pos:
        return "{}（无持仓）"
    return "{" + "、".join("%s:%d股" % (c, q) for c, q in sorted(pos.items())) + "}"


def _upstream_order_count(conn: sqlite3.Connection, sim_row) -> Optional[int]:
    """对照源：本次运行区间内组合层的订单总笔数（独立于审计账本）。"""
    try:
        row = conn.execute(
            "SELECT COUNT(*) FROM portfolio_order o "
            "JOIN portfolio_run r ON o.plan_id = r.plan_id "
            "WHERE r.trade_date >= ? AND r.trade_date <= ?",
            (str(sim_row["start_date"]), str(sim_row["end_date"]))).fetchone()
    except sqlite3.OperationalError:
        return None
    return int(row[0]) if row else None


def _check_seq(rows: Sequence[dict]) -> Tuple[bool, str]:
    """seq 必须从 1 开始逐条 +1（无缺口、无重复、无跳号）。"""
    if not rows:
        return True, "账本为空（0 条），无缺口可言"
    bad = []
    for i, r in enumerate(rows, start=1):
        got = int(r["seq"])
        if got != i:
            bad.append("第 %d 条期望 seq=%d，实际 %d" % (i, i, got))
            if len(bad) >= 3:
                break
    if bad:
        return False, "共 %d 条事件，缺口：" % len(rows) + "；".join(bad)
    return True, "共 %d 条事件，seq 1..%d 连续无缺口" % (len(rows), len(rows))


def _check_json(rows: Sequence[dict]) -> Tuple[bool, str]:
    """每一条事件的 payload 都必须能解析成 JSON 对象。"""
    bad = []
    for r in rows:
        try:
            got = json.loads(r["payload"])
        except (TypeError, ValueError) as exc:
            bad.append("seq=%s(%s)：%s" % (r["seq"], r["event_type"], exc))
            if len(bad) >= 3:
                break
            continue
        if not isinstance(got, dict):
            bad.append("seq=%s(%s)：payload 不是 JSON 对象，是 %s"
                       % (r["seq"], r["event_type"], type(got).__name__))
            if len(bad) >= 3:
                break
    if bad:
        return False, "共 %d 条事件，解析失败：" % len(rows) + "；".join(bad)
    return True, "共 %d 条事件，payload 全部可解析为 JSON 对象" % len(rows)


def summarize(checks: Sequence[Tuple[str, bool, str]]) -> Dict:
    """把六项结果汇总成一个结论（落库与打印共用这一处）。"""
    failed = [name for name, ok, _ in checks if not ok]
    return {
        "total": len(checks),
        "pass_count": len(checks) - len(failed),
        "fail_count": len(failed),
        "failed_names": failed,
        "passed": not failed,
    }


def format_checks(checks: Sequence[Tuple[str, bool, str]]) -> List[str]:
    """给命令行打印用的行。"""
    lines = []
    for name, ok, detail in checks:
        lines.append("  [%s] %s" % ("PASS" if ok else "FAIL", name))
        lines.append("         %s" % detail)
    return lines
