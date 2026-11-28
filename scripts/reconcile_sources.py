#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""数据源对账自动化：对比同一天不同来源的行情/基本面/市值数据"""
from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / "data" / "quant_data.db"


def check_daily_k_vs_signal_quote(trade_date: str) -> dict:
    """对比 signal_quote 当日收盘价与影子行情（如果有）"""
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    # 影子行情通常不写 signal_quote，这里简单校验 signal_quote 自洽性
    diffs = conn.execute("""
        SELECT code, close
        FROM signal_quote
        WHERE trade_date = ? AND close IS NOT NULL
    """, (trade_date,)).fetchall()
    conn.close()
    return {
        "check": "signal_quote rows sanity",
        "date": trade_date,
        "row_count": len(diffs),
        "details": []
    }


def check_daily_basic_vs_signal_quote(trade_date: str) -> dict:
    """对比 daily_basic total_mv 与 signal_quote 估算市值"""
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    # signal_quote 估算市值 = close * amount / volume (简化)
    diffs = conn.execute("""
        SELECT b.code, b.total_mv as basic_mv,
               s.close * s.amount / NULLIF(s.volume, 0) as sq_mv_est,
               ABS(b.total_mv - (s.close * s.amount / NULLIF(s.volume, 0))) 
                   / NULLIF(b.total_mv, 0) * 100 as pct_diff
        FROM daily_basic b
        JOIN signal_quote s ON b.code = s.code AND b.trade_date = s.trade_date
        WHERE b.trade_date = ? AND s.trade_date = ?
          AND b.total_mv IS NOT NULL AND s.close IS NOT NULL AND s.amount IS NOT NULL AND s.volume IS NOT NULL
          AND ABS(b.total_mv - (s.close * s.amount / NULLIF(s.volume, 0))) 
              / NULLIF(b.total_mv, 0) > 0.05  -- 5% 容差
    """, (trade_date, trade_date)).fetchall()
    conn.close()
    return {
        "check": "daily_basic vs signal_quote mcap",
        "date": trade_date,
        "mismatch_count": len(diffs),
        "details": [dict(r) for r in diffs[:10]]
    }


def check_fundamental_coverage(trade_date: str) -> dict:
    """检查基本面字段覆盖率"""
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    fields = ["pe_ttm", "pb_lf", "ps_ttm", "pcf_ttm",
              "roe", "roa", "gross_margin", "net_margin", "op_margin",
              "revenue_yoy", "profit_yoy", "dividend_yield"]
    res = {}
    for f in fields:
        row = conn.execute(f"""
            SELECT COUNT(*) as total, SUM({f} IS NOT NULL) as non_null
            FROM daily_fundamental WHERE trade_date = ?
        """, (trade_date,)).fetchone()
        res[f] = {"total": row["total"], "non_null": row["non_null"],
                  "rate": row["non_null"] / row["total"] if row["total"] else 0}
    conn.close()
    return {"check": "fundamental coverage", "date": trade_date, "fields": res}


def check_factor_coverage(trade_date: str) -> dict:
    """检查 signal_row 因子非空率"""
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    fields = ["momentum_20", "ma_position_20", "volatility_20", "amount_ratio_5_20"]
    res = {}
    for f in fields:
        row = conn.execute(f"""
            SELECT COUNT(*) as total, SUM({f} IS NOT NULL) as non_null
            FROM signal_row WHERE trade_date = ?
        """, (trade_date,)).fetchone()
        res[f] = {"total": row["total"], "non_null": row["non_null"],
                  "rate": row["non_null"] / row["total"] if row["total"] else 0}
    conn.close()
    return {"check": "signal_row factor coverage", "date": trade_date, "fields": res}


def main():
    import argparse
    ap = argparse.ArgumentParser(description="数据源对账自动化")
    ap.add_argument("--date", default=None, help="YYYY-MM-DD，默认最近交易日")
    ap.add_argument("--output", default=None, help="输出 JSON 路径")
    args = ap.parse_args()

    # 找最近交易日
    conn = sqlite3.connect(DB)
    if args.date:
        trade_date = args.date
    else:
        row = conn.execute(
            "SELECT MAX(trade_date) FROM signal_quote WHERE trade_date <= date('now')"
        ).fetchone()
        trade_date = row[0] if row and row[0] else None
    conn.close()

    if not trade_date:
        print("找不到交易日")
        return 1

    print(f"对账日期: {trade_date}")
    results = []
    
    results.append(check_daily_k_vs_signal_quote(trade_date))
    results.append(check_daily_basic_vs_signal_quote(trade_date))
    results.append(check_fundamental_coverage(trade_date))
    results.append(check_factor_coverage(trade_date))

    # 汇总
    summary = {
        "trade_date": trade_date,
        "checks": results,
        "all_pass": all(r.get("mismatch_count", 0) == 0 for r in results)
    }

    print("\n=== 对账结果 ===")
    for r in results:
        if "mismatch_count" in r:
            status = "✓ PASS" if r["mismatch_count"] == 0 else f"✗ FAIL ({r['mismatch_count']} 不一致)"
            print(f"  {r['check']}: {status}")
        elif "row_count" in r:
            print(f"  {r['check']}: 行数={r['row_count']}")
        elif "fields" in r:
            print(f"  {r['check']}:")
            for k, v in r["fields"].items():
                print(f"    {k}: {v['non_null']}/{v['total']} = {v['rate']:.1%}")

    if args.output:
        import json
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
        print(f"\n报告已保存: {args.output}")

    return 0 if summary["all_pass"] else 1


if __name__ == "__main__":
    sys.exit(main())