# -*- coding: utf-8 -*-
"""组合与风控层 · 命令行实现（qs.py 里的 portfolio 子命令）。

  python qs.py portfolio                      # 跑最近一个交易日：把信号层候选算成目标持仓与下单清单
  python qs.py portfolio --date 2026-09-30    # 指定交易日（该日须已有信号名单）
  python qs.py portfolio --action show        # 只看已落库的最近一次计划
  python qs.py portfolio --action list        # 看最近的几次计划
  python qs.py portfolio --action cut         # 回撤减仓演练（给定持仓与现价，算「卖哪些、卖多少」）
  python qs.py portfolio --holdings "600519:1000:100:85,000001:2000:10:9.5"  # 配合 cut 用

约定与项目其它子命令一致：返回退出码（0 正常 / 2 用法不对或数据缺失），不自己 sys.exit()。
"""

from __future__ import annotations

import json
import os
import sys
from argparse import Namespace
from typing import Dict, List

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import portfolio_env
import portfolio_core as pc
import portfolio_store as store
import signal_pipeline as sp

LINE = "-" * 78


def _pad(text: str, width: int) -> str:
    """按显示宽度补空格：汉字占两格，直接 %-10s 会对不齐。"""
    shown = sum(2 if ord(ch) > 0x2E80 else 1 for ch in str(text))
    return str(text) + " " * max(0, width - shown)


def _clip(text: str, width: int) -> str:
    text = str(text or "")
    out, shown = "", 0
    for ch in text:
        w = 2 if ord(ch) > 0x2E80 else 1
        if shown + w > width:
            return out + "…"
        out += ch
        shown += w
    return out


def _num(value, spec="%.2f"):
    return "-" if value is None else spec % float(value)


def _print_plan(result: pc.PlanResult) -> None:
    print("量化系统 · 组合与风控层 %s" % portfolio_env.PORTFOLIO_VERSION)
    print(LINE)
    print("计划编号   : %s%s" % (result.plan_id, "（复用已有记录，未重复落库）" if result.reused else ""))
    print("交易日     : %s" % result.trade_date)
    print("信号运行   : %s" % result.signal_run_id)
    print("数据版本   : %s" % (result.snapshot_version or "-"))
    print("资金规模   : %.2f 元" % result.cash)
    print("可用现金   : %.2f 元（跨计划台账重放后的剩余）"
          % (result.cash_available if result.cash_available else result.cash))
    print("合计使用   : %.2f 元（含手续费），剩余现金 %.2f 元" % (result.used_amount, result.cash_left))
    print("目标持仓   : %d 只，下单 %d 条（买 %d / 卖 %d）"
          % (result.target_count, len(result.orders),
             len(result.buys()), len(result.sells())))
    print(LINE)


def _print_orders(orders: List[Dict]) -> None:
    if not orders:
        print("（本计划没有生成下单清单）")
        return
    print("%s %s %s %s %s %s" % (_pad("方向", 6), _pad("代码", 8), _pad("名称", 14),
                                 _pad("股数", 10), _pad("参考价", 9), _pad("金额", 12)))
    for o in orders:
        print("%s %s %s %s %s %s" % (
            _pad("买入" if o["side"] == "buy" else "卖出", 6), _pad(o["code"], 8),
            _pad(_clip(o.get("name") or "", 12), 14), _pad(o["shares"], 10),
            _pad(_num(o.get("ref_price")), 9), _pad(_num(o.get("amount")), 12)))
    print(LINE)


def _print_risks(risks: List[Dict]) -> None:
    if not risks:
        print("风控记录：无（全部候选按规则正常通过）")
        return
    print("风控记录：%d 条" % len(risks))
    for r in risks:
        print("  [%s] %s %s：%s" % (
            r.get("rule") or "-", _pad(r.get("severity") or "-", 7),
            r.get("code") or "-", _clip(r.get("detail") or "", 90)))
    print(LINE)


def _payload_plan(result: pc.PlanResult) -> dict:
    return {
        "plan_id": result.plan_id, "trade_date": result.trade_date,
        "reused": result.reused, "signal_run_id": result.signal_run_id,
        "snapshot_version": result.snapshot_version,
        "cash": result.cash, "cash_available": result.cash_available,
        "used_amount": result.used_amount,
        "cash_left": result.cash_left, "target_count": result.target_count,
        "order_count": len(result.orders), "buy_count": len(result.buys()),
        "sell_count": len(result.sells()),
        "fingerprint": result.fingerprint,
        "orders": result.orders, "holdings": result.holdings, "risks": result.risks,
    }


def _parse_holdings(text: str) -> List[Dict]:
    """把 "600519:1000:100:85,000001:2000:10:9.5" 解析成 holdings 列表。"""
    holdings = []
    for part in str(text or "").split(","):
        part = part.strip()
        if not part:
            continue
        seg = [s.strip() for s in part.split(":")]
        if len(seg) < 4:
            raise ValueError("持仓格式应为 代码:股数:成本价:现价，收到：%s" % part)
        try:
            holdings.append({
                "code": seg[0], "name": seg[0], "shares": int(float(seg[1])),
                "cost_price": float(seg[2]), "cur_price": float(seg[3]),
            })
        except ValueError:
            raise ValueError("持仓里的数字不是数值：%s" % part)
    return holdings


def cmd_portfolio(args: Namespace) -> int:
    action = str(getattr(args, "action", None) or "plan").strip().lower()
    trade_date = getattr(args, "date", None)
    limit = getattr(args, "limit", None)
    want_json = bool(getattr(args, "json", False))
    cfg = portfolio_env.load_cfg()
    db = portfolio_env.resolve_db(cfg, getattr(args, "db", None))

    try:
        if action in ("plan", "p", ""):
            result = pc.run_portfolio(
                trade_date, cfg=cfg, db=db,
                continuous=not bool(getattr(args, "no_ledger", False)),
                force=bool(getattr(args, "force", False)))
            if want_json:
                print(json.dumps(_payload_plan(result), ensure_ascii=False, indent=2,
                                 default=str))
                return 0
            _print_plan(result)
            print("目标持仓（%d 只）" % len(result.holdings))
            for h in result.holdings:
                print("  %s %s  %d 股  目标市值 %.2f 元  权重 %.2f%%"
                      % (_pad(h["code"], 8), _pad(_clip(h.get("name") or "", 12), 14),
                         h["shares"], h["target_value"], (h.get("weight") or 0) * 100))
            print(LINE)
            print("下单清单")
            _print_orders(result.orders)
            _print_risks(result.risks)
            print("计划已落库：data/quant_data.db 的 portfolio_run / portfolio_order / "
                  "portfolio_holding / risk_event 四张表")
            return 0

        if action in ("show", "s"):
            conn = store.connect(db)
            try:
                store.init_schema(conn)
                plan = store.latest_plan(conn, trade_date)
                if plan is None:
                    print("还没有落过库的组合计划。先跑一次：python qs.py portfolio")
                    return 2
                orders = [dict(r) for r in store.plan_orders(conn, plan["plan_id"])]
                holdings = [dict(r) for r in store.plan_holdings(conn, plan["plan_id"])]
                risks = [dict(r) for r in store.plan_risks(conn, plan["plan_id"])]
                result = pc.PlanResult(
                    plan_id=plan["plan_id"], trade_date=plan["trade_date"],
                    reused=False, signal_run_id=plan["signal_run_id"],
                    snapshot_version=plan["snapshot_version"],
                    cash=plan["cash"],
                    cash_available=(plan["cash_available"]
                                    if "cash_available" in plan.keys() else plan["cash"]),
                    used_amount=plan["used_amount"],
                    cash_left=plan["cash_left"], target_count=plan["target_count"],
                    fingerprint=plan["fingerprint"],
                    config_fingerprint=plan["config_fingerprint"],
                    orders=orders, holdings=holdings, risks=risks,
                )
                if want_json:
                    print(json.dumps(_payload_plan(result), ensure_ascii=False,
                                     indent=2, default=str))
                    return 0
                _print_plan(result)
                print("目标持仓（%d 只）" % len(holdings))
                for h in holdings:
                    print("  %s %s  %d 股  目标市值 %.2f 元  权重 %.2f%%"
                          % (_pad(h["code"], 8), _pad(_clip(h.get("name") or "", 12), 14),
                             h["shares"], h["target_value"], (h.get("weight") or 0) * 100))
                print(LINE)
                print("下单清单")
                _print_orders(orders)
                _print_risks(risks)
                return 0
            finally:
                conn.close()

        if action in ("list", "l"):
            conn = store.connect(db)
            try:
                store.init_schema(conn)
                plans = store.recent_plans(conn, int(limit or 10))
                if not plans:
                    print("还没有落过库的组合计划。")
                    return 2
                print("%s %s %s %s %s %s" % (_pad("交易日", 12), _pad("计划编号", 22),
                                             _pad("信号运行", 24), _pad("数据版本", 22),
                                             _pad("下单数", 8), "使用金额"))
                for plan in plans:
                    print("%s %s %s %s %s %s" % (
                        _pad(plan["trade_date"], 12), _pad(plan["plan_id"], 22),
                        _pad(plan["signal_run_id"], 24), _pad(plan["snapshot_version"], 22),
                        _pad(plan["order_count"], 8), _num(plan["used_amount"])))
                return 0
            finally:
                conn.close()

        if action in ("cut", "c"):
            holdings = _parse_holdings(getattr(args, "holdings", None))
            if not holdings:
                print("cut 需要 --holdings \"代码:股数:成本价:现价,...\"，例如：")
                print("  python qs.py portfolio --action cut "
                      "--holdings \"600519:1000:100:85,000001:2000:10:9.5\"")
                return 2
            result = pc.run_cut_plan(trade_date, cfg=cfg, db=db, holdings=holdings,
                                     persist=True)
            if want_json:
                print(json.dumps(result, ensure_ascii=False, indent=2, default=str))
                return 0
            print("量化系统 · 组合与风控层 %s（回撤减仓演练）" % portfolio_env.PORTFOLIO_VERSION)
            print(LINE)
            print("交易日     : %s" % result["trade_date"])
            print("组合回撤   : %.2f%%" % (result["drawdown"] * 100))
            print("成本市值   : %.2f 元" % result["cost_value"])
            if result.get("plan_id"):
                print("计划编号   : %s" % result["plan_id"])
            print(LINE)
            print("减仓清单")
            _print_orders(result["orders"])
            _print_risks(result["risks"])
            return 0

        print("portfolio 只支持 --action plan / show / list / cut，收到的是：%s" % action)
        return 2
    except (sp.NotTradeDateError, pc.PortfolioError, ValueError) as exc:
        print("[组合与风控层] %s" % exc)
        return 2


def cmd_portfolio_selfcheck(args: Namespace) -> int:
    """qs.py portfolio-selfcheck：跑组合层自检（等价于 verify_portfolio.py）。"""
    import verify_portfolio
    return verify_portfolio.main([
        "--run-dir", os.path.join(_HERE, "_verify_work"),
        "--report", os.path.join(_HERE, "verify_report.txt"),
    ])
