# -*- coding: utf-8 -*-
"""纸上模拟层 · 命令行实现（qs.py 里的 simulation 子命令）。

  python qs.py simulation                      # 重放组合层全部已落库计划，纸上记账
  python qs.py simulation --action status      # 看最近一次模拟运行的账户汇总
  python qs.py simulation --action trades      # 看最近一次运行的成交明细
  python qs.py simulation --action daily       # 看最近一次运行的每日净值曲线
  python qs.py simulation --action positions   # 看最近一次运行的持仓账

约定与项目其它子命令一致：返回退出码（0 正常 / 2 用法不对或数据缺失），不自己 sys.exit()。
"""

from __future__ import annotations

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import simulation_env
import simulation_store as store
from simulation_core import SimResult, run_simulation

LINE = "-" * 78


def _fmt_pct(v: float) -> str:
    return "%+.2f%%" % (v * 100)


def _fmt_num(v, fmt="%.2f", scale=1.0) -> str:
    """把指标格式化成字串；None / NaN / ±inf → "-"（数学上无定义时不编数）。

    与 backtest_cli._fmt_num 同款：老 run 没有统一指标三列时落库为 NULL，
    读回来是 None，这里统一显示成「-」，不硬凑 0.00 充数。
    """
    try:
        f = float(v)
    except (TypeError, ValueError):
        return "-"
    if f != f or f in (float("inf"), float("-inf")):
        return "-"
    return fmt % (f * scale)


def _pad(text: str, width: int) -> str:
    text = str(text)
    return text[:width].ljust(width)


def _review_line(raw: dict) -> str:
    """把独立复核结论压成一行。实现只有一份（metrics_check.review_summary_line）。"""
    try:
        from quant.core.metrics_check import review_summary_line
        return review_summary_line(raw)
    except Exception:               # noqa: BLE001  复核模块不可用不该把 CLI 搞挂
        return "结论未能格式化（见 logs/）"


def _print_summary(res: SimResult, version: str) -> None:
    print("量化系统 · 纸上模拟层 %s" % version)
    print(LINE)
    print("运行编号   : %s%s" % (res.run_id, "（复用已有记录）" if res.reused else ""))
    print("重放区间   : %s ~ %s（%d 份组合计划）" % (res.start_date, res.end_date,
                                                  res.plan_count))
    print("初始资金   : %.2f 元" % res.initial_cash)
    print("成交笔数   : %d（买入/卖出合计）" % res.trade_count)
    print("跳过笔数   : %d（买入现金不足 %d / 卖出无持仓 %d）"
          % (res.skipped_count, res.skipped_buy, res.skipped_sell))
    print(LINE)
    print("期末现金   : %.2f 元" % res.end_cash)
    print("期末持仓市值: %.2f 元（%d 只）" % (res.position_value, len(res.positions)))
    print("期末总资产 : %.2f 元" % res.total_value)
    print("总盈亏     : %.2f 元（%s）" % (res.total_pnl, _fmt_pct(res.total_pnl_pct)))
    print("最大回撤   : %.2f%%" % (res.max_drawdown * 100))
    print("年化收益   : %s（精确年化，幂运算外推；不是线性近似）"
          % _fmt_num(res.annual_return, "%.2f%%", 100.0))
    print("夏普       : %s（无风险利率 0，样本标准差）" % _fmt_num(res.sharpe))
    print("日胜率     : %s（当日组合收益 R_t>0 的占比，%d 个交易日）"
          % (_fmt_num(res.win_rate_daily, "%.2f%%", 100.0), res.n_days))
    print("换手       : 总 %s / 年化 %s（Σ|w_t − w_{t-1}|，w_0=0）"
          % (_fmt_num(res.turnover_total), _fmt_num(res.turnover_annual, "%.1f")))
    nd = len(res.dailies or [])
    if nd and nd < 20:
        print("⚠️ 注意     : 净值曲线只有 %d 个交易日，「年化 / 夏普」是把这几天外推成"
              "一整年，不具统计意义，别当结论。" % nd)
    raw = getattr(res, "metrics_check", None)
    if isinstance(raw, dict) and raw:
        print("复核       : %s" % _review_line(raw))
    if res.note:
        print("备注       : %s" % res.note)
    print(LINE)


def _print_trades(res: SimResult) -> None:
    print("%s %s %s %s %s %s %s %s" % (_pad("交易日", 11), _pad("代码", 9),
                                        _pad("名称", 10), _pad("方向", 6),
                                        _pad("股数", 8), _pad("价", 10),
                                        _pad("费用", 9), "已实现盈亏"))
    for t in res.trades:
        pnl = "" if t.get("realized_pnl") is None else _pad(t["realized_pnl"], 12)
        print("%s %s %s %s %s %s %s %s" % (
            _pad(t["trade_date"], 11), _pad(t["code"], 9),
            _pad(t.get("name") or "", 10), _pad(t["side"], 6),
            _pad(t["shares"], 8), _pad(t["price"], 10), _pad(t["fee"], 9), pnl))
    print(LINE)


def _print_dailies(res: SimResult) -> None:
    print("%s %s %s %s %s %s %s" % (_pad("交易日", 11), _pad("现金", 12),
                                    _pad("持仓市值", 12), _pad("总资产", 12),
                                    _pad("浮盈", 10), _pad("已实现", 10), "回撤"))
    for d in res.dailies:
        print("%s %s %s %s %s %s %s" % (
            _pad(d["trade_date"], 11), _pad(d["cash"], 12),
            _pad(d["position_value"], 12), _pad(d["total_value"], 12),
            _pad(d["pnl_float"], 10), _pad(d["realized_pnl"], 10),
            "%.2f%%" % (d["drawdown"] * 100)))
    if any(d.get("note") for d in res.dailies):
        print("定价备注   : %s" % "；".join(
            "%s %s" % (d["trade_date"], d["note"])
            for d in res.dailies if d.get("note")))
    print(LINE)


def _print_positions(res: SimResult) -> None:
    print("%s %s %s %s %s %s" % (_pad("代码", 9), _pad("名称", 10),
                                 _pad("股数", 8), _pad("成本价", 10),
                                 _pad("成本市值", 12), "开仓日"))
    for p in res.positions:
        print("%s %s %s %s %s %s" % (
            _pad(p["code"], 9), _pad(p.get("name") or "", 10),
            _pad(p["shares"], 8), _pad(p["cost_price"], 10),
            _pad(p["cost_value"], 12), p["open_date"]))
    print(LINE)


def _clean(v):
    """把指标值转成可安全 JSON 化的值；None / NaN / ±inf → None（JSON 里是 null）。

    与落库口径一致：数学上无定义就落 null，不硬凑 0.0 冒充「有值」。
    """
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def _payload(res: SimResult) -> dict:
    return {
        "run_id": res.run_id, "start_date": res.start_date,
        "end_date": res.end_date, "initial_cash": res.initial_cash,
        "plan_count": res.plan_count, "trade_count": res.trade_count,
        "skipped_count": res.skipped_count,
        "skipped_buy": res.skipped_buy, "skipped_sell": res.skipped_sell,
        "end_cash": res.end_cash,
        "position_value": res.position_value, "total_value": res.total_value,
        "total_pnl": res.total_pnl, "total_pnl_pct": res.total_pnl_pct,
        "max_drawdown": res.max_drawdown, "reused": res.reused,
        # 统一指标（第五批）：老记录这几列是 NULL → None。
        "sharpe": _clean(res.sharpe),
        "turnover_total": _clean(res.turnover_total),
        "turnover_annual": _clean(res.turnover_annual),
        "annual_return": _clean(res.annual_return),
        "win_rate_daily": _clean(res.win_rate_daily),
        "n_days": res.n_days,
        "metrics_check": getattr(res, "metrics_check", None) or None,
        "note": res.note, "trades": res.trades,
        "positions": res.positions, "dailies": res.dailies,
    }


def _load_latest(args) -> SimResult:
    """读最近一次模拟运行，还原成 SimResult（show/trades/daily/positions 共用）。"""
    cfg = simulation_env.load_cfg()
    db = simulation_env.resolve_db(cfg, getattr(args, "db", None))
    conn = store.connect(db)
    try:
        store.init_schema(conn)
        rec = store.latest_run(conn, getattr(args, "date", None))
        if rec is None:
            print("还没有模拟运行记录。先跑 python qs.py simulation。", file=sys.stderr)
            return None
        trades = [dict(r) for r in store.run_trades(conn, rec["run_id"])]
        positions = [dict(r) for r in store.run_positions(conn, rec["run_id"])]
        dailies = [dict(r) for r in store.run_dailies(conn, rec["run_id"])]
        return SimResult(
            run_id=rec["run_id"], start_date=rec["start_date"],
            end_date=rec["end_date"], initial_cash=rec["initial_cash"],
            plan_count=rec["plan_count"], trade_count=rec["trade_count"],
            skipped_count=rec["skipped_count"],
            skipped_buy=(rec["skipped_buy"] if "skipped_buy" in rec.keys() else 0),
            skipped_sell=(rec["skipped_sell"] if "skipped_sell" in rec.keys() else 0),
            end_cash=rec["end_cash"],
            position_value=rec["position_value"], total_value=rec["total_value"],
            total_pnl=rec["total_pnl"], total_pnl_pct=rec["total_pnl_pct"],
            max_drawdown=rec["max_drawdown"], fingerprint=rec["fingerprint"],
            reused=False, note=rec["note"] or "",
            # 统一指标（第五批）：老记录可能没有这几列 → 取不到给 None，打印「-」。
            sharpe=(rec["sharpe"] if "sharpe" in rec.keys() else None),
            turnover_total=(rec["turnover_total"] if "turnover_total" in rec.keys() else None),
            turnover_annual=(rec["turnover_annual"] if "turnover_annual" in rec.keys() else None),
            annual_return=(rec["annual_return"] if "annual_return" in rec.keys() else None),
            win_rate_daily=(rec["win_rate_daily"] if "win_rate_daily" in rec.keys() else None),
            n_days=(rec["n_days"] if "n_days" in rec.keys() else 0),
            trades=trades, positions=positions, dailies=dailies,
        )
    finally:
        conn.close()


def cmd_simulation(args) -> int:
    """qs.py simulation —— 重放组合层订单做纸上模拟（args 为 argparse.Namespace）。"""
    action = str(getattr(args, "action", None) or "run").strip().lower()
    trade_date = getattr(args, "date", None)
    want_json = bool(getattr(args, "json", False))
    cfg = simulation_env.load_cfg()
    db = simulation_env.resolve_db(cfg, getattr(args, "db", None))

    if action in ("run", "r", ""):
        try:
            res = run_simulation(trade_date, cfg=cfg, db=db)
        except Exception as exc:
            print("[纸上模拟层] %s" % exc)
            return 2
        if want_json:
            print(json.dumps(_payload(res), ensure_ascii=False, indent=2,
                             default=str))
            return 0
        _print_summary(res, simulation_env.SIMULATION_VERSION)
        _print_trades(res)
        _print_positions(res)
        _print_dailies(res)
        print("模拟已落库：simulation_run / simulation_trade / simulation_position / "
              "simulation_daily 四张表")
        return 0

    res = _load_latest(args)
    if res is None:
        return 2
    if action in ("status", "s"):
        if want_json:
            print(json.dumps(_payload(res), ensure_ascii=False, indent=2,
                             default=str))
            return 0
        _print_summary(res, simulation_env.SIMULATION_VERSION)
        return 0
    if action in ("trades", "t"):
        _print_summary(res, simulation_env.SIMULATION_VERSION)
        _print_trades(res)
        return 0
    if action in ("daily", "d"):
        _print_summary(res, simulation_env.SIMULATION_VERSION)
        _print_dailies(res)
        return 0
    if action in ("positions", "p"):
        _print_summary(res, simulation_env.SIMULATION_VERSION)
        _print_positions(res)
        return 0

    print("simulation 只支持 --action run / status / trades / daily / positions，"
          "收到的是：%s" % action)
    return 2


def cmd_simulation_selfcheck(args) -> int:
    """qs.py simulation-selfcheck —— 跑本层自检（同 verify_simulation.py）。"""
    from verify_simulation import main as vs_main
    return vs_main([])
