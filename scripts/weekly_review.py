#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""周末复盘：生成 Markdown 周报，存 data/weekly_YYYYMMDD.md

用法：
  python scripts/weekly_review.py              # 以昨天为周五
  python scripts/weekly_review.py 2026-11-22   # 指定周五日期
"""
from __future__ import annotations

import json
import sqlite3
import statistics
import sys
from datetime import datetime, timedelta
from pathlib import Path

# GBK 控制台修复
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"
SIG_ACC = ROOT / "data" / "signal_accuracy.json"


def parse_date(s: str) -> datetime:
    return datetime.strptime(s, "%Y-%m-%d")


def main(argv: list[str] | None = None) -> int:
    argv = argv or sys.argv[1:]
    if argv:
        friday = parse_date(argv[0])
    else:
        friday = datetime.now() - timedelta(days=1)
    monday = friday - timedelta(days=4)

    friday_s = friday.strftime("%Y-%m-%d")
    monday_s = monday.strftime("%Y-%m-%d")

    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row

    # 本周交易（simulation_trade）
    trades = conn.execute("""
        SELECT trade_date, code, name, side, shares, price, fee, realized_pnl, ref_plan_id
        FROM simulation_trade
        WHERE trade_date BETWEEN ? AND ? AND side='sell' AND realized_pnl IS NOT NULL
        ORDER BY trade_date
    """, (monday_s, friday_s)).fetchall()

    # 本周信号（signal_run，决策模式 filter）
    sigs = conn.execute("""
        SELECT sr.trade_date, COUNT(*) as n, GROUP_CONCAT(sr2.code) as codes
        FROM signal_run sr
        JOIN signal_row sr2 ON sr2.run_id = sr.run_id
        WHERE sr.trade_date BETWEEN ? AND ? AND sr.is_decision=1
        GROUP BY sr.trade_date ORDER BY sr.trade_date
    """, (monday_s, friday_s)).fetchall()

    # 统计
    if trades:
        pnls = [t["realized_pnl"] for t in trades]
        pnl_pcts = [t["realized_pnl"] / (t["price"] * t["shares"]) * 100 for t in trades if t["price"] * t["shares"] > 0]
        wins = [t for t in trades if t["realized_pnl"] > 0]
        total_pnl = sum(pnls)
        win_rate = len(wins) / len(trades) * 100
        avg_win = statistics.mean([t["realized_pnl"] for t in wins]) if wins else 0
        avg_loss = statistics.mean([t["realized_pnl"] for t in trades if t["realized_pnl"] <= 0]) if any(t["realized_pnl"] <= 0 for t in trades) else 0
        pl_ratio = abs(avg_win / avg_loss) if avg_loss else 0
    else:
        total_pnl = win_rate = pl_ratio = avg_win = avg_loss = 0
        pnls = pnl_pcts = []

    # 读 signal_accuracy（因子有效性）
    factor_lines = []
    try:
        with open(SIG_ACC, 'r', encoding='utf-8', errors='ignore') as f:
            sa = json.load(f)
        for h in ['5', '10']:
            for v in ['F', 'A']:
                if h in sa['horizons'] and v in sa['horizons'][h]:
                    hd = sa['horizons'][h][v]
                    clean = [r for r in hd.get('recent', []) if monday_s <= r['trade_date'] <= friday_s]
                    if clean:
                        avg_ex = statistics.mean([r['excess'] for r in clean]) * 10000  # bp
                        avg_hit = statistics.mean([r['hit_rate'] for r in clean]) * 100
                        ic_t = hd.get('ic_t')
                        if ic_t is not None:
                            factor_lines.append(f"- H{h} {v}: {len(clean)}天  超额{avg_ex:+.1f}bp  命中{avg_hit:.1f}%  IC_t={ic_t:.2f}")
                        else:
                            factor_lines.append(f"- H{h} {v}: {len(clean)}天  超额{avg_ex:+.1f}bp  命中{avg_hit:.1f}%")
    except Exception:
        factor_lines.append("- 因子有效性读取失败")

    # 平均收益率行
    if pnl_pcts:
        avg_ret_line = f"- 平均收益率: {statistics.mean(pnl_pcts):+.2f}%  (样本 {len(pnl_pcts)})"
    else:
        avg_ret_line = "- 平均收益率: 无平仓样本"

    # 生成 Markdown
    md = f"""# 周复盘 {monday_s} ~ {friday_s}

## 📊 本周模拟盘损益
- 交易笔数: {len(trades)}
- 总盈亏: {total_pnl:+,.0f} 元
- 胜率: {win_rate:.1f}%
- 盈亏比: {pl_ratio:.2f}
- 平均盈: {avg_win:+,.0f}  平均亏: {avg_loss:+,.0f}
{avg_ret_line}

## 📈 逐笔明细
| 日期 | 代码 | 名称 | 方向 | 股数 | 价格 | 费用 | 已实现盈亏 | 计划 |
|------|------|------|------|------|------|------|------------|------|
"""
    for t in trades:
        md += f"| {t['trade_date']} | {t['code']} | {t['name']} | {t['side']} | {t['shares']} | {t['price']:.2f} | {t['fee']:.2f} | {t['realized_pnl']:+,.0f} | {t['ref_plan_id']} |\n"

    md += f"\n## 🎯 本周信号 (F模式)\n| 日期 | 数量 | 代码 |\n|------|------|------|\n"
    for s in sigs:
        md += f"| {s['trade_date']} | {s['n']} | {s['codes']} |\n"

    if factor_lines:
        md += f"\n## 📐 本周因子有效性 (干净段)\n" + "\n".join(factor_lines) + "\n"

    # 当前持仓快照
    pos_rows = conn.execute("""
        SELECT sp.code, sp.name, sp.shares, sp.cost_price, sp.open_date,
               (sp.shares * sp.cost_price) as cost_val
        FROM simulation_position sp
        JOIN simulation_run sr ON sr.run_id = sp.run_id
        WHERE sr.end_date = (SELECT MAX(end_date) FROM simulation_run)
          AND sp.status = 'open'
        ORDER BY sp.code
    """).fetchall()

    if pos_rows:
        md += "\n## 📦 当前持仓\n| 代码 | 名称 | 股数 | 成本价 | 成本市值 | 开仓日 |\n|------|------|------|--------|----------|--------|\n"
        for p in pos_rows:
            md += f"| {p['code']} | {p['name']} | {p['shares']} | {p['cost_price']:.2f} | {p['cost_val']:,.0f} | {p['open_date']} |\n"

    out = ROOT / "data" / f"weekly_{friday_s.replace('-', '')}.md"
    out.write_text(md, encoding="utf-8")
    print(f"周报已生成: {out}")
    return 0


if __name__ == "__main__":
    import json
    sys.exit(main())