# -*- coding: utf-8 -*-
"""因子方向稳健性检查：把回测区间按 3 段切分，看每个因子每段的 IC 方向是否一致。
只读；报告追加进 logs\\factor_health_<日期>.md 的「方向稳健性」节。
"""
from __future__ import annotations

import os
import re
import sqlite3
import sys
from datetime import datetime

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
DB = os.path.join(ROOT, "data", "quant_data.db")
LOGS = os.path.join(ROOT, "logs")

import factor_lib as fl
import backtest_core as bt

FACTOR_NAMES = ["momentum_20", "ma_position_20", "amount_ratio_5_20", "volatility_20"]


def rank_values(values):
    n = len(values)
    order = sorted(range(n), key=lambda i: values[i])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    return ranks


def spearman(xs, ys):
    n = len(xs)
    if n < 3:
        return None
    rx, ry = rank_values(xs), rank_values(ys)
    mx, my = sum(rx) / n, sum(ry) / n
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den = (sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry)) ** 0.5
    return num / den if den else None


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    # 【2026-10-26 巡检 #6】同 factor_health：只认完整 run，否则会拿空跑/半成品做稳健性检验
    run = conn.execute(
        "SELECT * FROM signal_backtest_run WHERE COALESCE(is_complete, 0) = 1 "
        "ORDER BY created_at DESC LIMIT 1").fetchone()
    if run is None:
        print("没有完整的回测记录（样本≥30 且年化/总收益/最大回撤齐全），先跑一次完整回测：")
        print("  python qs.py signal-backtest")
        return 2
    run_id = run["run_id"]
    picks = conn.execute(
        "SELECT * FROM signal_backtest_pick WHERE run_id=? AND return_pct IS NOT NULL ORDER BY trade_date, code",
        (run_id,),
    ).fetchall()
    conn.close()

    codes = sorted({re.sub(r"^(sh|sz|bj)", "", str(p["code"])) for p in picks})
    bars, _, _ = bt.fetch_history_bars(codes, str(run["start_date"]), str(run["end_date"]),
                                       lambda c: "", ["sina", "tencent", "eastmoney"])

    params_by_name = {nm: dict(fl.get_factor(nm).params) for nm in FACTOR_NAMES}
    rows = []
    for p in picks:
        code = re.sub(r"^(sh|sz|bj)", "", str(p["code"]))
        bf = bars.get(code)
        if not bf:
            continue
        window = [b for b in bf if str(b.date) <= str(p["trade_date"])]
        fl.ensure_as_of(window, str(p["trade_date"]))
        if not window:
            continue
        fv = {nm: fl.compute_one(fl.get_factor(nm), window, params_by_name[nm]) for nm in FACTOR_NAMES}
        rows.append({"date": str(p["trade_date"]), "ret": float(p["return_pct"]), "f": fv})

    rows.sort(key=lambda r: r["date"])
    dates = [r["date"] for r in rows]
    lo, hi = dates[0], dates[-1]
    # 按日期三等分
    n = len(rows)
    segs = [("第1段(最早)", rows[: n // 3]), ("第2段(中间)", rows[n // 3: 2 * n // 3]), ("第3段(最新)", rows[2 * n // 3:])]

    lines = []
    lines.append("## 方向稳健性（按时间分三段，逐段看 IC 方向）")
    lines.append("")
    lines.append("- 区间：%s ~ %s，样本 %d，按时间三等分。" % (lo, hi, n))
    lines.append("")
    lines.append("| 因子 | 登记方向 | 第1段 IC | 第2段 IC | 第3段 IC | 三段是否一致 |")
    lines.append("| --- | --- | --- | --- | --- | --- |")
    for nm in FACTOR_NAMES:
        spec = fl.get_factor(nm)
        ics = []
        for label, seg in segs:
            vals, rets = [], []
            for r in seg:
                v = r["f"].get(nm)
                if v is None:
                    continue
                vals.append(v); rets.append(r["ret"])
            ics.append(spearman(vals, rets) if len(vals) >= 3 else None)
        fmt = lambda v: "%.3f" % v if v is not None else "-"
        signs = [("+" if v is not None and v > 0 else "-" if v is not None else "?") for v in ics]
        consistent = signs[0] == signs[1] == signs[2] and "?" not in signs
        # 方向一致性 = 三段同号
        lines.append("| %s(%s) | %s | %s | %s | %s | %s |"
                     % (spec.label, nm, "大" if spec.higher_is_better else "小",
                        fmt(ics[0]), fmt(ics[1]), fmt(ics[2]),
                        "一致(%s)" % signs[0] if consistent else "不一致(%s)" % "/".join(signs)))
    lines.append("")
    lines.append("判读：IC 同号且绝对值>=0.1 才算「方向稳定」；同号但都接近 0 是稳定噪音；"
                 "符号翻转说明因子方向随行情漂移，不能简单反转。")
    lines.append("")

    report = os.path.join(LOGS, "factor_health_%s.md" % datetime.now().strftime("%Y%m%d"))
    with open(report, "a", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print("\n".join(lines))
    print("已追加：%s" % report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
