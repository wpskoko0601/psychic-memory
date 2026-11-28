# -*- coding: utf-8 -*-
"""组合与风控层 · 核心算法。

一句话说明它干了什么：
    从「信号层名单 + 资金规模 + 风控参数」算出目标持仓表 + 下单清单 + 风控触发记录，
    并支持「组合回撤超过设定线时给出减仓清单」。

四条纪律（写在代码里而不是注释里）：
  · 整手：所有买卖手数都是 100 的整数倍，买不起一手就不买并留痕。
  · 上限：单票上限、总仓位上限都写成代码，越界必须被挡下并写 risk_event（拒绝理由可追溯）。
  · 幂等：plan_id 与计划指纹都由内容推导，同样的输入重跑得到同一份计划，不新增。
  · 对账：下单清单金额合计（含手续费估算）与资金规模对得上，差额不超过留出现金比例。

本层的下单清单只用于纸上模拟，不流向任何外部系统、不产生真实报单。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import os
import sqlite3
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import portfolio_env
import portfolio_store as store

portfolio_env.ensure_paths()
import signal_env                        # noqa: E402
import signal_pipeline as sp             # noqa: E402
import signal_store as sstore            # noqa: E402
from quant.core import cost_profile as cp  # noqa: E402  # P0-10 唯一按笔成本口径
import trade_calendar as tcal            # noqa: E402

CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

LOT = 100                                # 一手 = 100 股（A股整手规则）
MAX_PLAN_TOP = 200                       # 单份计划最多给多少只候选分配资金（防御性上限）


class PortfolioError(Exception):
    """组合层通用异常。"""


class NoCandidatesError(PortfolioError):
    """信号名单里没有可成交的候选。"""


@dataclass
class PlanResult:
    """一次「目标持仓规划」的完整结果。"""

    plan_id: str
    trade_date: str
    reused: bool
    signal_run_id: str
    snapshot_version: str
    cash: float
    fingerprint: str
    config_fingerprint: str
    orders: List[Dict]          # portfolio_order 行
    holdings: List[Dict]        # portfolio_holding 行
    risks: List[Dict]           # risk_event 行
    used_amount: float
    cash_left: float
    target_count: int
    cash_available: float = 0.0   # 跨计划台账后本计划实际可用的现金
    note: str = ""

    def buys(self) -> List[Dict]:
        return [o for o in self.orders if o["side"] == portfolio_env.SIDE_BUY]

    def sells(self) -> List[Dict]:
        return [o for o in self.orders if o["side"] == portfolio_env.SIDE_SELL]

    def brief(self) -> str:
        return ("交易日 %s：候选 %d 只 → 目标持仓 %d 只，下单 %d 行（买 %d / 卖 %d），"
                "使用 %.2f 元，剩余现金 %.2f 元，风控触发 %d 条"
                % (self.trade_date, self.target_count, len(self.holdings),
                   len(self.orders), len(self.buys()), len(self.sells()),
                   self.used_amount, self.cash_left, len(self.risks)))


# ---------------------------------------------------------------------------
# 计划指纹（内容决定，与运行时刻无关）
# ---------------------------------------------------------------------------
def plan_fingerprint(trade_date: str, signal_run_id: str, snapshot_version: str,
                     cands: Sequence[Dict], params: Dict,
                     ledger: Optional[Dict] = None) -> str:
    """计划指纹：只由输入内容决定，所以同输入连跑两次一致。

    ledger：跨计划资金台账快照（可用现金 + 已持仓），编进指纹是为了让
    「台账状态不同」的两份计划成为两条记录（否则会被幂等复用、新台账丢失）。
    """
    payload = {
        "trade_date": trade_date,
        "signal_run_id": signal_run_id,
        "snapshot_version": snapshot_version,
        "cands": [{"code": c["code"], "close": c.get("close"),
                   "rank": c.get("rank"), "score": c.get("score")} for c in cands],
        "params": {k: (round(float(v), 8) if isinstance(v, (int, float)) else str(v))
                   for k, v in sorted(params.items())
                   if k != "version"},
        "ledger": ledger or {},
        "version": portfolio_env.PORTFOLIO_VERSION,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return "md5:" + hashlib.md5(raw).hexdigest()


def config_fingerprint(params: Dict) -> str:
    payload = {}
    for k, v in sorted(params.items()):
        if k == "version":
            payload[k] = str(v)
        else:
            try:
                payload[k] = round(float(v), 8)
            except (TypeError, ValueError):
                payload[k] = str(v)
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()[:16]


# ---------------------------------------------------------------------------
# 跨计划资金台账：重放「该日之前」的订单，得到当日开盘前的可用现金与持仓
# ---------------------------------------------------------------------------
def _next_open_day(conn: sqlite3.Connection, day: str) -> str:
    """day 之后的下一个开市日；日历覆盖不到时回退 day 本身（只影响持有天数估算）。"""
    row = conn.execute(
        "SELECT MIN(cal_date) AS d FROM trade_calendar "
        "WHERE exchange = ? AND is_open = 1 AND cal_date > ?",
        (tcal.DEFAULT_EXCHANGE, str(day))).fetchone()
    return str(row["d"]) if row and row["d"] else str(day)


def _count_open_days(conn: sqlite3.Connection, start: str, end: str) -> int:
    """[start, end) 区间内的开市日数量；start/end 缺失或倒挂返回 0。"""
    if not start or not end or str(start) >= str(end):
        return 0
    row = conn.execute(
        "SELECT COUNT(*) AS c FROM trade_calendar "
        "WHERE exchange = ? AND is_open = 1 AND cal_date >= ? AND cal_date < ?",
        (tcal.DEFAULT_EXCHANGE, str(start), str(end))).fetchone()
    return int(row["c"] or 0)


def ledger_before(conn: sqlite3.Connection, day: str, *, initial_cash: float,
                  ) -> Tuple[float, Dict[str, Dict]]:
    """只读重放「day 之前」已落库计划的所有订单，算出当前可用现金与持仓。

    返回 (cash_available, positions)；positions: code -> {"shares", "cost_price",
    "open_date", "open_exec_date"}。

    为什么需要它：修复「组合层每份计划都用初始资金重算等权预算」导致的多份计划
    合计超发（历史上 9 份计划合计发出 3.5 倍本金的委托，下游模拟层只能靠
    「现金不足」兜底拒单）。台账把上游的账打通，让每份计划都按真实剩余现金分配。

    open_date / open_exec_date（2026-10-27 加）：持有到期轮出要知道「这一批
    是什么时候建的仓」。open_date 是决策日，open_exec_date 是 T+1 成交日；
    持有天数从成交日起算。部分卖出不清空批次，清仓后再次买入会重建批次。

    重放规则与模拟层一致（同一套账）：
      · buy：现金 -= amount + fee；持仓按加权平均成本累加；
      · sell：现金 += 该笔金额 - fee；持仓递减，清零即移除。
    排序 (trade_date, plan_id, code, side) 保证确定性。
    """
    rows = conn.execute(
        "SELECT o.plan_id, r.trade_date AS plan_date, o.code, o.side, o.shares, "
        "o.amount, o.fee FROM portfolio_order o "
        "JOIN portfolio_run r ON r.plan_id = o.plan_id "
        "WHERE r.trade_date < ? "
        "ORDER BY r.trade_date, o.plan_id, o.code, o.side", (str(day),)).fetchall()
    cash = float(initial_cash)
    positions: Dict[str, Dict] = {}
    for o in rows:
        code = str(o["code"])
        shares = int(o["shares"] or 0)
        if shares <= 0:
            continue
        amount = float(o["amount"] or 0.0)
        fee = float(o["fee"] or 0.0)
        if o["side"] == portfolio_env.SIDE_BUY:
            cash -= (amount + fee)
            old = positions.get(code)
            if old:
                total = old["shares"] + shares
                old["cost_price"] = (old["cost_price"] * old["shares"] + amount + fee) / total
                old["shares"] = total
            else:
                plan_date = str(o["plan_date"])
                positions[code] = {
                    "shares": shares,
                    "cost_price": (amount + fee) / shares,
                    "open_date": plan_date,
                    "open_exec_date": _next_open_day(conn, plan_date),
                }
        elif o["side"] == portfolio_env.SIDE_SELL:
            pos = positions.get(code)
            if not pos or pos["shares"] <= 0:
                continue
            sold = min(shares, pos["shares"])
            cash += amount * (sold / float(shares)) - fee
            pos["shares"] -= sold
            if pos["shares"] <= 0:
                positions.pop(code, None)
    return round(cash, 2), positions


# ---------------------------------------------------------------------------
# 从信号层取「候选名单」
# ---------------------------------------------------------------------------
def resolve_signal_run(conn: sqlite3.Connection, trade_date: str,
                       signal_run_id: Optional[str] = None) -> Tuple[sqlite3.Row, List[Dict]]:
    """取某个交易日的一份信号名单。

    signal_run_id 给定时用指定的那份；否则用该交易日最新一份。
    候选 = LONG_CANDIDATE 且 tradable=1，按 rank 升序。
    """
    if signal_run_id:
        run = conn.execute(
            "SELECT * FROM signal_run WHERE run_id = ? AND trade_date = ?",
            (str(signal_run_id), str(trade_date))).fetchone()
        if run is None:
            raise PortfolioError("找不到信号运行记录：%s（交易日 %s）" % (signal_run_id, trade_date))
    else:
        run = sstore.latest_run(conn, trade_date)
        if run is None:
            raise PortfolioError(
                "交易日 %s 没有信号层运行记录。先跑一次：python qs.py signals --date %s"
                % (trade_date, trade_date))
    rows = [dict(r) for r in sstore.run_rows(conn, str(run["run_id"]))]
    cands = [r for r in rows
             if r["signal_type"] == sp.SIGNAL_LONG and r.get("tradable")]
    cands.sort(key=lambda r: (r["rank"] is None, r["rank"] or 0, r["code"]))
    return run, cands


def _price_map(conn: sqlite3.Connection, day: str, run_id: str) -> Dict[str, float]:
    """当日可用于估值/卖出参考的收盘价表（code -> close）。

    先读 signal_quote（信号层落的当日全池快照，覆盖持仓里不在候选名单的票），
    再用 signal_row 的 close 补缺。取不到的票由调用方回退到成本价并留痕。
    """
    out: Dict[str, float] = {}
    try:
        for r in conn.execute(
                "SELECT code, close FROM signal_quote "
                "WHERE trade_date = ? AND close IS NOT NULL", (str(day),)):
            try:
                out[str(r["code"])] = float(r["close"])
            except (TypeError, ValueError):
                continue
    except sqlite3.OperationalError:      # 老库没有 signal_quote：退回 signal_row
        pass
    try:
        for r in sstore.run_rows(conn, str(run_id)):
            code = str(r["code"])
            if code not in out and r["close"]:
                out[code] = float(r["close"])
    except sqlite3.Error:
        pass
    return out


# ---------------------------------------------------------------------------
# 买入侧：资金分配 → 整手 → 风控拦截 → 对账
# ---------------------------------------------------------------------------
def _lot_size(budget: float, ref_price: float) -> int:
    """在预算内买得起的最大整手数；买不起一手返回 0。"""
    if ref_price <= 0:
        return 0
    # 每手成本 = 一手金额 + 该手摊的手续费估算（先按一手金额估，买不起就降）
    lot_amount = LOT * ref_price
    fee = round(cp.compute_trade_cost(lot_amount, False), 2) if lot_amount > 0 else 0.0
    per_lot_cost = lot_amount + fee
    if per_lot_cost <= 0:
        return 0
    return int(math.floor(budget / per_lot_cost)) * LOT


def plan_buy_orders(cash: float, position_cap: float, total_pos_cap: float,
                    cands: Sequence[Dict], *,
                    total_value: Optional[float] = None,
                    target_count: Optional[int] = None,
                    budget_cap: Optional[float] = None
                    ) -> Tuple[List[Dict], List[Dict], List[Dict]]:
    """把候选名单变成买入清单 + 目标持仓 + 风控记录。

    规则（都写成代码）：
      1. 等权分配：每只候选的预算 = 总资产 × 总仓位上限 / 目标持仓数。
         目标持仓数默认 = 候选数（兼容旧调用）；组合层会传「最多 max_positions 只」。
      2. 单票封顶：预算超过 总资产 × 单票上限 时截断，记 position_cap 风控；
      3. 整手取整：买不起一手就放弃该票，记 insufficient_funds 风控；
      4. 总仓对账：合计使用（含手续费）不得超过 budget_cap（默认 = 可用现金），
         超过按比例压缩并记 total_pos_cap 风控。

    为什么从「剩余现金」改成「总资产」（2026-10-27）：
      旧口径 `cash × total_pos_cap / 候选数` 会让「持仓越多 → 现金越少 →
      每只预算越小」，最后连一手都买不起（10-26 八个候选全部因预算 2460.90
      买不起一手被放弃）。仓位上限本来就是「占总资产的比例」，分母必须是
      总资产，不是剩余现金。budget_cap 只负责「现金不够时不能透支」。

    返回 (orders, holdings, risks)。holdings 是本次买入的目标持仓。
    """
    orders: List[Dict] = []
    holdings: List[Dict] = []
    risks: List[Dict] = []

    cash = max(0.0, float(cash))
    total_value = float(total_value) if total_value is not None else cash
    if total_value <= 0:
        total_value = cash
    target_count = int(target_count) if target_count else max(1, len(cands))
    budget_cap = float(budget_cap) if budget_cap is not None else cash
    budget_cap = min(cash, max(0.0, budget_cap))

    if not cands:
        risks.append({
            "code": None, "rule": "no_candidate",
            "severity": "warn",
            "before_value": 0.0, "after_value": 0.0,
            "detail": "信号名单里没有可成交的候选，本计划不买入任何股票。",
        })
        return orders, holdings, risks

    cands = cands[: MAX_PLAN_TOP]
    per_budget = total_value * total_pos_cap / float(target_count)
    cap_value = total_value * position_cap
    remaining = budget_cap

    rows: List[Dict] = []
    for c in cands:
        ref_price = float(c.get("close") or 0.0)
        if ref_price <= 0:
            risks.append({
                "code": c["code"], "rule": "no_ref_price",
                "severity": "warn",
                "before_value": 0.0, "after_value": 0.0,
                "detail": "%s（%s）没有参考价，跳过。" % (c.get("name") or c["code"], c["code"]),
            })
            continue
        rank = c.get("rank")
        if per_budget > cap_value + 1e-9:
            risks.append({
                "code": c["code"], "rule": "position_cap",
                "severity": "block",
                "before_value": round(per_budget, 2),
                "after_value": round(cap_value, 2),
                "detail": ("%s（%s）等权预算 %.2f 元超过单票上限（总资产 %.2f 元 × %.0f%% = %.2f 元），"
                           "截断到单票上限。")
                % (c.get("name") or c["code"], c["code"], per_budget,
                   total_value, position_cap * 100, cap_value),
            })
        budget = min(per_budget, cap_value, remaining)
        if budget <= 0:
            risks.append({
                "code": c["code"], "rule": "total_pos_cap",
                "severity": "warn",
                "before_value": round(remaining, 2), "after_value": 0.0,
                "detail": ("%s（%s）可用买入额度已用完（剩余 %.2f 元），本计划不再买入。")
                % (c.get("name") or c["code"], c["code"], remaining),
            })
            continue

        shares = _lot_size(budget, ref_price)
        if shares <= 0:
            risks.append({
                "code": c["code"], "rule": "insufficient_funds",
                "severity": "warn",
                "before_value": round(budget, 2),
                "after_value": 0.0,
                "detail": ("%s（%s）预算 %.2f 元连一手（%d 股 × %.2f 元）都买不起，放弃。")
                % (c.get("name") or c["code"], c["code"], budget, LOT, ref_price),
            })
            continue

        amount = round(shares * ref_price, 2)
        fee = round(cp.compute_trade_cost(amount, False), 2)
        remaining = round(remaining - amount - fee, 2)
        rows.append({
            "code": c["code"], "name": c.get("name") or "",
            "rank": rank, "ref_price": ref_price, "shares": shares,
            "amount": amount, "fee": fee,
        })

    # 总仓对账：含手续费合计不得超过 budget_cap；超了就按比例压缩手数
    used = sum(r["amount"] + r["fee"] for r in rows)
    if used > budget_cap + 1e-6:
        scale = (budget_cap / used) if used > 0 else 0.0
        risks.append({
            "code": None, "rule": "total_pos_cap",
            "severity": "block",
            "before_value": round(used, 2),
            "after_value": round(budget_cap, 2),
            "detail": ("合计使用 %.2f 元（含手续费）超过本次可用买入额度 %.2f 元，"
                       "全部手数按 %.4f 倍压缩后重算。") % (used, budget_cap, scale),
        })
        for r in rows:
            r["shares"] = int(math.floor(r["shares"] * scale / LOT)) * LOT
            r["amount"] = round(r["shares"] * r["ref_price"], 2)
            r["fee"] = round(cp.compute_trade_cost(r["amount"], False), 2) if r["amount"] > 0 else 0.0
        rows = [r for r in rows if r["shares"] > 0]

    for r in rows:
        orders.append({
            "code": r["code"],
            "side": portfolio_env.SIDE_BUY,
            "shares": r["shares"],
            "ref_price": r["ref_price"],
            "amount": r["amount"],
            "fee": r["fee"],
            "reason": ("信号候选（排名 %s）按目标仓位买入 %d 股，参考价 %.2f 元。"
                       % (r.get("rank") or "-", r["shares"], r["ref_price"])),
        })
        holdings.append({
            "code": r["code"], "name": r["name"],
            "shares": r["shares"],
            "target_value": round(r["shares"] * r["ref_price"], 2),
            "weight": round(r["amount"] / total_value, 6) if total_value > 0 else 0.0,
        })

    orders.sort(key=lambda o: (o["code"]))
    holdings.sort(key=lambda h: (h["code"]))
    return orders, holdings, risks


# ---------------------------------------------------------------------------
# 卖出侧 A：持有到期轮出（2026-10-27 新增）
# ---------------------------------------------------------------------------
def plan_expired_sells(conn: sqlite3.Connection, day: str,
                       positions: Dict[str, Dict], price_of: Dict[str, float],
                       hold_days: int
                       ) -> Tuple[List[Dict], List[Dict]]:
    """把「持有满 hold_days 个交易日」的台账持仓生成卖单（整批卖出）。

    持有天数从**成交日**（open_exec_date，即建仓计划日的下一个开市日）算到
    决策日 day 之前：`count_open_days(成交日, day)`。当它 >= hold_days - 1
    时，今天收盘生成卖单，明天开盘成交——与回测「持有 hold_days 根 K 线后
    结算」大致对齐（纸面多一个开盘，回测是收盘估值，差异如实写在 reason 里）。

    为什么在组合层生成卖单而不是让模拟层自己卖：卖单必须和买单一样进
    portfolio_order、进计划指纹、进订单状态机，否则「计划 vs 成交」无法对账，
    卖出的理由也无处留痕。
    """
    orders: List[Dict] = []
    risks: List[Dict] = []
    due = max(0, int(hold_days) - 1)
    for code in sorted(positions):
        pos = positions[code]
        shares = int(pos.get("shares") or 0)
        if shares <= 0:
            continue
        basis = str(pos.get("open_exec_date") or pos.get("open_date") or "")
        held = _count_open_days(conn, basis, day) if basis else 0
        if held < due:
            continue
        price = float(price_of.get(code) or pos.get("cost_price") or 0.0)
        if price <= 0:
            risks.append({
                "code": code, "rule": "hold_expired_no_price",
                "severity": "warn", "before_value": float(held), "after_value": 0.0,
                "detail": ("%s 持有已满 %d 个交易日，但当日没有可用价格，无法生成到期卖单。"
                           % (code, hold_days)),
            })
            continue
        amount = round(shares * price, 2)
        fee = round(cp.compute_trade_cost(amount, True), 2)
        orders.append({
            "code": code,
            "side": portfolio_env.SIDE_SELL,
            "shares": shares,
            "ref_price": price,
            "amount": amount,
            "fee": fee,
            "reason": ("持有到期轮出：建仓成交日 %s，截至 %s 已持有 %d 个交易日"
                       "（≥ %d），卖出 %d 股，参考价 %.2f 元。"
                       % (basis or "?", day, held, hold_days, shares, price)),
        })
        risks.append({
            "code": code, "rule": "hold_expired",
            "severity": "warn",
            "before_value": float(held), "after_value": float(hold_days),
            "detail": ("%s 持有 %d 个交易日已到期（阈值 %d），生成到期卖出 %d 股。"
                       % (code, held, hold_days, shares)),
        })
    return orders, risks


# ---------------------------------------------------------------------------
# 卖出侧 B：回撤超线 → 减仓清单
# ---------------------------------------------------------------------------
def plan_sell_orders(cash: float, drawdown_line: float, cut_ratio: float,
                     holdings: Sequence[Dict]) -> Tuple[List[Dict], List[Dict], float, float]:
    """给定当前持仓与市价，组合回撤超过设定线时给出「卖哪些、卖多少」。

    holdings 每项：{code, name, shares, cost_price, cur_price}（均为每股价格）。
    回撤 = (当前市值 - 成本市值) / 成本市值。
    触发：回撤 ≤ -drawdown_line → 每只卖出持仓的 cut_ratio（至少一手），生成 sell 清单。
    返回 (sell_orders, risks, drawdown, cost_value)。
    """
    orders: List[Dict] = []
    risks: List[Dict] = []

    cost_value = sum(float(h.get("shares") or 0) * float(h.get("cost_price") or 0.0)
                     for h in holdings)
    cur_value = sum(float(h.get("shares") or 0) * float(h.get("cur_price") or 0.0)
                    for h in holdings)
    if cost_value <= 0:
        risks.append({
            "code": None, "rule": "drawdown",
            "severity": "warn",
            "before_value": 0.0, "after_value": 0.0,
            "detail": "没有可用的成本市值，无法计算回撤，不生成减仓清单。",
        })
        return orders, risks, 0.0, 0.0

    drawdown = (cur_value - cost_value) / cost_value
    if drawdown > -drawdown_line + 1e-9:
        return orders, risks, drawdown, cost_value

    risks.append({
        "code": None, "rule": "drawdown",
        "severity": "block",
        "before_value": round(drawdown, 6),
        "after_value": round(-drawdown_line, 6),
        "detail": ("组合回撤 %.2f%% 已跌破减仓线 -%.2f%%，触发减仓：每只卖出持仓的 %.0f%%"
                   "（至少一手），控制风险敞口。")
        % (drawdown * 100, drawdown_line * 100, cut_ratio * 100),
    })
    for h in holdings:
        shares = int(float(h.get("shares") or 0))
        if shares <= 0:
            continue
        sell_shares = int(math.floor(shares * cut_ratio / LOT)) * LOT
        if sell_shares <= 0:
            sell_shares = LOT
        sell_shares = min(sell_shares, shares)
        cur_price = float(h.get("cur_price") or 0.0)
        if cur_price <= 0:
            continue
        amount = round(sell_shares * cur_price, 2)
        fee = round(cp.compute_trade_cost(amount, True), 2)
        orders.append({
            "code": h["code"],
            "side": portfolio_env.SIDE_SELL,
            "shares": sell_shares,
            "ref_price": cur_price,
            "amount": amount,
            "fee": fee,
            "reason": ("组合回撤超线，%s 卖出持仓的 %.0f%%（%d 股），参考价 %.2f 元。"
                       % (h.get("name") or h["code"], cut_ratio * 100, sell_shares, cur_price)),
        })
    orders.sort(key=lambda o: o["code"])
    return orders, risks, drawdown, cost_value


# ---------------------------------------------------------------------------
# 总入口：跑一份完整计划并落库（幂等）
# ---------------------------------------------------------------------------
def run_portfolio(trade_date: Optional[str] = None, *, cfg: Optional[dict] = None,
                  db: Optional[str] = None, signal_run_id: Optional[str] = None,
                  continuous: bool = True,
                  force: bool = False,
                  quiet: bool = False) -> PlanResult:
    """跑一次「目标持仓规划」并落库，返回结果。

    trade_date 不填 = 最近一个交易日；库里没有信号名单时会明确报错（先跑 signals）。

    continuous=True（默认）：开启跨计划资金台账——等权预算按「该日之前已落库计划
    重放后的剩余现金」算，且台账里已有持仓的票不再重复买入。
    continuous=False：退回旧行为（每份计划都用初始资金），仅用于对照/回归。
    """
    cfg = cfg if cfg is not None else portfolio_env.load_cfg()
    db_path = portfolio_env.resolve_db(cfg, db)
    conn = store.connect(db_path)
    try:
        store.init_schema(conn)
        sstore.init_schema(conn)             # 同一个库文件：组合层也要能读信号表

        day = sp.resolve_trade_date(conn, trade_date)
        run, cands = resolve_signal_run(conn, day, signal_run_id)

        params = portfolio_env.params(cfg)
        initial_cash = params["cash"]
        hold_days = int(params.get("hold_days") or portfolio_env.DEFAULT_HOLD_DAYS)

        # 跨计划资金台账：重放该日之前已落库的订单 → 当日开盘前的可用现金与持仓
        if continuous:
            cash_avail, prev_pos = ledger_before(
                conn, day, initial_cash=initial_cash)
        else:
            cash_avail, prev_pos = round(float(initial_cash), 2), {}
        cash = float(initial_cash)

        # 当日价表与总资产：仓位上限的分母是「总资产」而不是「剩余现金」。
        # 旧口径拿剩余现金当分母，持仓越满预算越小，最后连一手都买不起。
        price_of = _price_map(conn, day, str(run["run_id"]))
        pos_value = sum(
            float(price_of.get(c) or p.get("cost_price") or 0.0) * int(p.get("shares") or 0)
            for c, p in prev_pos.items())
        total_value = round(cash_avail + pos_value, 2)
        if total_value <= 0:
            total_value = round(cash_avail, 2)

        # ① 先卖：持有满 hold_days 个交易日的批次到期轮出。
        #    卖单与买单一样进 portfolio_order / 指纹 / 状态机；模拟层按“先卖后买”执行。
        sell_orders: List[Dict] = []
        expiry_risks: List[Dict] = []
        if continuous and prev_pos:
            sell_orders, expiry_risks = plan_expired_sells(
                conn, day, prev_pos, price_of, hold_days)
        sold_codes = {o["code"] for o in sell_orders}
        remaining_pos = {c: p for c, p in prev_pos.items() if c not in sold_codes}
        sell_proceeds = round(sum(o["amount"] - o["fee"] for o in sell_orders), 2)
        remaining_value = sum(
            float(price_of.get(c) or p.get("cost_price") or 0.0) * int(p.get("shares") or 0)
            for c, p in remaining_pos.items())

        # ② 再买：台账里仍持有（未到期）的票不重复买；当天刚卖出的票也不当天买回，
        #    避免同一 code 在同一天同时出现 buy/sell 两张单。
        held_codes = set(remaining_pos)
        new_cands = [c for c in cands
                     if c["code"] not in held_codes and c["code"] not in sold_codes]
        skipped_held = [c for c in cands if c["code"] in held_codes]

        # 目标持仓只数（默认「信号.候选数量」，情绪档位会覆盖）：
        # 已持有未到期的票先占名额，剩下的才留给新候选。
        regime_risks: List[Dict] = []
        max_positions = int(params.get("max_positions") or 0)
        if max_positions > 0:
            target_count = max_positions
            slots = max(0, max_positions - len(remaining_pos))
        else:
            slots = len(new_cands)
            target_count = max(1, len(remaining_pos) + len(new_cands))
        if len(new_cands) > slots:
            for c in new_cands[slots:]:
                regime_risks.append({
                    "code": c["code"], "rule": "regime_max_positions",
                    "severity": "warn",
                    "before_value": float(len(new_cands)), "after_value": float(slots),
                    "detail": ("%s（%s）按目标持仓数上限 %d 只（已持有 %d 只）被截出本计划"
                               "（候选 %d 只）。")
                    % (c.get("name") or c["code"], c["code"], target_count,
                       len(remaining_pos), len(new_cands)),
                })
            new_cands = new_cands[:slots]

        # ③ 买入额度：总资产 × 总仓位上限 − 未到期持仓市值；同时不能超过
        #    「现金 + 到期卖出回款」。卖出先成交、买入后成交，回款可以当天用。
        total_cap_value = total_value * params["total_pos_cap"]
        budget_cap = max(0.0, min(cash_avail + sell_proceeds,
                                  total_cap_value - remaining_value))
        orders, holdings, risks = plan_buy_orders(
            cash_avail + sell_proceeds, params["position_cap"], params["total_pos_cap"],
            new_cands,
            total_value=total_value, target_count=target_count, budget_cap=budget_cap)
        risks = regime_risks + expiry_risks + risks
        for c in skipped_held:
            risks.insert(0, {
                "code": c["code"], "rule": "already_held",
                "severity": "warn",
                "before_value": round(float(cash_avail), 2), "after_value": 0.0,
                "detail": ("%s（%s）在跨计划台账里已有持仓 %d 股（未到期），本计划不再重复买入。"
                           % (c.get("name") or c["code"], c["code"],
                              int((remaining_pos.get(c["code"]) or {}).get("shares", 0)))),
            })

        used = round(sum(o["amount"] + o["fee"] for o in orders), 2)
        cash_left = round(cash_avail + sell_proceeds - used, 2)
        ledger = {
            "cash_available": round(float(cash_avail), 2),
            "positions": {
                k: {"shares": int(v["shares"]), "open_date": v.get("open_date")}
                for k, v in sorted(prev_pos.items())
            },
        }
        fp = plan_fingerprint(day, str(run["run_id"]),
                              str(run["data_version_tag"] or ""), cands, params,
                              ledger=ledger)
        # 同日多份计划防重复分配资金（2026-10-27）：
        # 台账只重放「该日之前」的计划，同一天第二份计划会以为同一笔现金还在，
        # 两份计划各自发出委托 → 模拟层只能靠现金不足拒单。历史 10-16/10-20 都出现过。
        # 同指纹会走 save_plan 的幂等复用；不同指纹则拒绝，确认要重算请加 --force。
        if continuous and not force:
            others = conn.execute(
                "SELECT plan_id FROM portfolio_run "
                "WHERE trade_date = ? AND fingerprint <> ? "
                "AND signal_run_id NOT LIKE 'cut:%' "
                "ORDER BY created_at", (day, fp)).fetchall()
            if others:
                raise PortfolioError(
                    "交易日 %s 已有另一份组合计划（%s）。为避免同一笔现金被两份计划"
                    "重复分配，本次拒绝生成；确认要重算请加 --force（旧计划会保留）。"
                    % (day, "、".join(str(r["plan_id"]) for r in others[:3])))
        cprint = config_fingerprint(params)
        plan_id = "pf-%s-%s" % (day.replace("-", ""), fp[4:16])
        created_at = dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat()

        # 卖单先落（同一交易日模拟层会先执行卖、再执行买）。
        for o in sell_orders:
            o.update({"signal_id": "hold:%s" % day,
                      "snapshot_version": "portfolio-" + portfolio_env.PORTFOLIO_VERSION})
        buy_orders = list(orders)
        for o in buy_orders:
            o.update({"signal_id": str(run["run_id"]),
                      "snapshot_version": str(run["data_version_tag"] or "")})

        meta = {
            "plan_id": plan_id, "trade_date": day, "created_at": created_at,
            "portfolio_version": portfolio_env.PORTFOLIO_VERSION,
            "signal_run_id": str(run["run_id"]),
            "snapshot_version": str(run["data_version_tag"] or ""),
            "cash": initial_cash, "cash_available": round(float(cash_avail), 2),
            "position_cap": params["position_cap"],
            "total_pos_cap": params["total_pos_cap"],
            "fee_rate": params["fee_rate"], "min_fee": params["min_fee"],
            "drawdown_line": params["drawdown_line"], "cut_ratio": params["cut_ratio"],
            "target_count": len(holdings),
            "order_count": len(buy_orders) + len(sell_orders),
            "buy_count": len(buy_orders), "sell_count": len(sell_orders),
            "used_amount": used, "cash_left": cash_left,
            "risk_event_count": len(risks),
            "fingerprint": fp, "config_fingerprint": cprint,
            "note": ("信号名单 %s（%s）；台账：现金 %.2f、持仓 %d 只（市值 %.2f）、"
                     "总资产 %.2f；持有期 %d 日，到期卖出 %d 只（回款 %.2f）；"
                     "本次买入 %d 只（含费 %.2f）"
                     % (run["run_id"], run["data_version_tag"] or "无快照",
                        float(cash_avail), len(prev_pos), pos_value, total_value,
                        hold_days, len(sell_orders), sell_proceeds,
                        len(buy_orders), used)),
        }

        order_rows = [{**o, "plan_id": plan_id, "trade_date": day}
                      for o in sell_orders + buy_orders]
        holding_rows = [{**h, "plan_id": plan_id, "trade_date": day} for h in holdings]
        risk_rows = [{**r, "plan_id": plan_id, "trade_date": day} for r in risks]

        plan_id, reused = store.save_plan(conn, meta, order_rows, holding_rows, risk_rows)

        return PlanResult(
            plan_id=plan_id, trade_date=day, reused=reused,
            signal_run_id=str(run["run_id"]),
            snapshot_version=str(run["data_version_tag"] or ""),
            cash=initial_cash, cash_available=round(float(cash_avail), 2),
            fingerprint=fp, config_fingerprint=cprint,
            orders=order_rows, holdings=holding_rows, risks=risk_rows,
            used_amount=used, cash_left=cash_left,
            target_count=len(holdings), note=meta["note"])
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 减仓入口：给定当前持仓与市价，回撤超线时输出卖出清单（可选落库）
# ---------------------------------------------------------------------------
def run_cut_plan(trade_date: Optional[str] = None, *, cfg: Optional[dict] = None,
                 db: Optional[str] = None, holdings: Optional[Sequence[Dict]] = None,
                 persist: bool = False, quiet: bool = False) -> Dict:
    """回撤减仓演练。holdings 每项：{code, name, shares, cost_price, cur_price}。

    persist=True 时也按 portfolio_run 的样式落一份「减仓计划」（side=sell），
    便于自检验证与留痕。返回汇总 dict。
    """
    cfg = cfg if cfg is not None else portfolio_env.load_cfg()
    db_path = portfolio_env.resolve_db(cfg, db)
    conn = store.connect(db_path)
    try:
        store.init_schema(conn)
        params = portfolio_env.params(cfg)
        day = sp.resolve_trade_date(conn, trade_date)
        holdings = list(holdings or [])
        orders, risks, drawdown, cost_value = plan_sell_orders(
            params["cash"], params["drawdown_line"], params["cut_ratio"],
            holdings)

        for o in orders:
            o.update({"signal_id": "cut:%s" % day,
                      "snapshot_version": "portfolio-" + portfolio_env.PORTFOLIO_VERSION})

        if persist and orders:
            fp = plan_fingerprint(day, "cut:%s" % day, "cut", holdings, params)
            plan_id = "pf-%s-%s" % (day.replace("-", ""), fp[4:16])
            created_at = dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat()
            sell_value = sum(o["amount"] for o in orders)
            meta = {
                "plan_id": plan_id, "trade_date": day, "created_at": created_at,
                "portfolio_version": portfolio_env.PORTFOLIO_VERSION,
                "signal_run_id": "cut:%s" % day, "snapshot_version": "cut",
                "cash": params["cash"], "position_cap": params["position_cap"],
                "total_pos_cap": params["total_pos_cap"],
                "fee_rate": params["fee_rate"], "min_fee": params["min_fee"],
                "drawdown_line": params["drawdown_line"], "cut_ratio": params["cut_ratio"],
                "target_count": len(orders),
                "order_count": len(orders), "buy_count": 0, "sell_count": len(orders),
                "used_amount": sell_value, "cash_left": params["cash"] + sell_value,
                "risk_event_count": len(risks),
                "fingerprint": fp, "config_fingerprint": config_fingerprint(params),
                "note": "回撤减仓演练（组合回撤 %.2f%%）" % (drawdown * 100),
            }
            order_rows = [{**o, "plan_id": plan_id, "trade_date": day} for o in orders]
            risk_rows = [{**r, "plan_id": plan_id, "trade_date": day} for r in risks]
            plan_id, _ = store.save_plan(conn, meta, order_rows, [], risk_rows)
            return {"plan_id": plan_id, "trade_date": day, "drawdown": drawdown,
                    "cost_value": cost_value, "orders": order_rows,
                    "risks": risk_rows, "reused": False}

        return {"plan_id": None, "trade_date": day, "drawdown": drawdown,
                "cost_value": cost_value, "orders": orders,
                "risks": risks, "reused": False}
    finally:
        conn.close()
