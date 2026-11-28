#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""盘中/收盘：一键看当前模拟持仓浮盈、日盈亏、夏普、最大回撤。

用法：
  python scripts/intraday_pnl.py              # 用最新交易日
  python scripts/intraday_pnl.py 2026-11-17   # 指定交易日
"""
from __future__ import annotations

import sqlite3
import statistics
import sys
from pathlib import Path

# GBK 控制台修复
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"
sys.path.insert(0, str(ROOT / "src" / "quant" / "signals"))
sys.path.insert(0, str(ROOT / "src"))
import signal_env  # noqa: E402
signal_env.ensure_paths()
import shadow_pool as sp  # noqa: E402


def latest_trade_date(conn: sqlite3.Connection) -> str:
    row = conn.execute(
        "SELECT MAX(cal_date) FROM trade_calendar WHERE is_open=1"
    ).fetchone()
    return row[0] if row else ""


def to_sina_code(code: str) -> str:
    """转换为新浪实时接口格式：sh600519 / sz000001"""
    code = str(code).strip()
    if code.startswith(("sh", "sz")):
        return code
    if code.startswith(("6", "9")):  # 沪市主板/科创板
        return "sh" + code
    return "sz" + code  # 深市/北交所


def from_sina_code(code: str) -> str:
    """新浪格式转回纯代码"""
    code = str(code).strip()
    if code.startswith(("sh", "sz")):
        return code[2:]
    return code


def main(argv: list[str] | None = None) -> int:
    argv = argv or sys.argv[1:]
    target = argv[0] if argv else None

    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row

    if target is None:
        target = latest_trade_date(conn)
    print(f"\n=== 模拟盘盘中估值 · {target} ===")

    # 当前持仓（按模拟层最新 run 的 simulation_position）
    pos_rows = conn.execute("""
        SELECT sp.code, sp.name, sp.shares, sp.cost_price, sp.open_date
        FROM simulation_position sp
        JOIN simulation_run sr ON sr.run_id = sp.run_id
        WHERE sr.end_date = (SELECT MAX(end_date) FROM simulation_run)
          AND sp.status = 'open'
        ORDER BY sp.code
    """).fetchall()

    if not pos_rows:
        print("当前无持仓")
        return 0

    codes = [r["code"] for r in pos_rows]
    sina_codes = [to_sina_code(c) for c in codes]

    # 拉实时快照（shadow_pool 的全市场实时接口，含当前价）
    print(f"拉取实时行情 ({len(codes)} 只)...")
    try:
        spot_rows = sp.fetch_spot_snapshot(timeout=20, max_pages=60)
        # spot_rows: [{code, name, price, open, high, low, close, volume, amount, ...}, ...]
        # sina 返回的 code 带前缀，转回纯代码做映射
        spot_map = {from_sina_code(str(r.get("code"))): r for r in spot_rows}
    except Exception as e:
        print(f"实时行情获取失败: {e}")
        return 1

    print(f"\n{'代码':<8} {'名称':<8} {'成本':>8} {'现价':>8} {'数量':>6} {'市值':>10} {'浮盈':>10} {'浮盈%':>8}")
    total_mv = 0.0
    total_pnl = 0.0
    has_price = 0
    for r in pos_rows:
        code = r["code"]
        spot = spot_map.get(code)
        if not spot:
            print(f"{code:<8} {r['name']:<8} {'行情缺失':>8}")
            continue
        # sina spot 返回的字段：price=现价, open/high/low/close/volume/amount
        last = float(spot.get("price") or spot.get("close") or 0)
        if last <= 0:
            print(f"{code:<8} {r['name']:<8} {'价格异常':>8}")
            continue
        cost = r["cost_price"]
        qty = r["shares"]
        mv = last * qty
        pnl = (last - cost) * qty
        pnl_pct = (last / cost - 1) * 100
        total_mv += mv
        total_pnl += pnl
        has_price += 1
        print(f"{code:<8} {r['name']:<8} {cost:>8.2f} {last:>8.2f} {qty:>6} {mv:>10.0f} {pnl:>+10.0f} {pnl_pct:>+7.2f}%")

    if has_price == 0:
        print("\n⚠️  实时行情全部缺失（可能是非交易时间、周末、或接口限流）")
        print("   回退到模拟盘最近收盘价估值...")

        # 回退：用 simulation_daily 最近一天的持仓市值
        last_daily = conn.execute("""
            SELECT position_value, total_value, cash FROM simulation_daily
            WHERE run_id = (SELECT run_id FROM simulation_run ORDER BY end_date DESC LIMIT 1)
            ORDER BY trade_date DESC LIMIT 1
        """).fetchone()
        if last_daily:
            total_mv = last_daily["position_value"]
            cash = last_daily["cash"]
            total_nav = last_daily["total_value"]
            print(f"\n现金: {cash:,.0f}  持仓市值: {total_mv:,.0f}  总净值: {total_nav:,.0f}")
            print(f"(基于 {target} 收盘估值，非实时)")
        return 0

    cash_row = conn.execute("""
        SELECT cash FROM simulation_daily
        WHERE run_id = (SELECT run_id FROM simulation_run ORDER BY end_date DESC LIMIT 1)
        ORDER BY trade_date DESC LIMIT 1
    """).fetchone()
    cash = cash_row["cash"] if cash_row else 0.0
    total_nav = cash + total_mv

    print(f"\n现金: {cash:,.0f}  持仓市值: {total_mv:,.0f}  总净值: {total_nav:,.0f}")
    print(f"总浮盈: {total_pnl:+,.0f} ({total_pnl/total_mv*100:+.2f}%)")

    # 近期收益序列（算夏普/回撤/胜率/盈亏比）
    rets = [r["pnl_pct"] for r in conn.execute("""
        SELECT pnl_pct FROM simulation_trade
        WHERE side='sell' AND realized_pnl IS NOT NULL
        ORDER BY trade_date DESC LIMIT 60
    """).fetchall()]

    if rets:
        import math
        mu = statistics.mean(rets)
        sigma = statistics.stdev(rets) if len(rets) > 1 else 0
        sharpe = mu / sigma * math.sqrt(242) if sigma else 0

        # 最大回撤（基于逐笔权益曲线）
        eq = 1.0
        peak = 1.0
        max_dd = 0.0
        for r in reversed(rets):
            eq *= (1 + r)
            peak = max(peak, eq)
            max_dd = max(max_dd, (peak - eq) / peak)

        wins = sum(1 for x in rets if x > 0)
        avg_win = statistics.mean([x for x in rets if x > 0]) if wins else 0
        avg_loss = statistics.mean([x for x in rets if x <= 0]) if any(x <= 0 for x in rets) else 0
        pl_ratio = abs(avg_win / avg_loss) if avg_loss else 0

        print(f"\n近 {len(rets)} 笔已平仓：")
        print(f"  胜率: {wins/len(rets)*100:.1f}%  盈亏比: {pl_ratio:.2f}")
        print(f"  平均盈: {avg_win*100:+.2f}%  平均亏: {avg_loss*100:+.2f}%")
        print(f"  夏普: {sharpe:.2f}  最大回撤: {max_dd*100:.1f}%")

    return 0


if __name__ == "__main__":
    sys.exit(main())