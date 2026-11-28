# -*- coding: utf-8 -*-
"""因子体检（factor health check）：用真实回测明细逐笔现算四因子，
按「分组命中率 + 秩相关 IC」判断每个因子是否真的有区分度。

只读：不写主库、不改任何代码；历史行情走新浪/腾讯裸 HTTP（与回测同一套）。
报告落 logs\\factor_health_<日期>.md。

用法：cd /d D:\\量化系统\\src\\quant\\signals && python factor_health.py
"""

from __future__ import annotations

import os
import re
import sqlite3
import sys
from collections import defaultdict
from datetime import datetime

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))  # 项目根目录
DB = os.path.join(ROOT, "data", "quant_data.db")
LOGS = os.path.join(ROOT, "logs")

import factor_lib as fl
import backtest_core as bt

FACTOR_NAMES = ["momentum_20", "ma_position_20", "amount_ratio_5_20", "volatility_20"]


def rank_values(values):
    """秩（并列取平均）。values 无 None。"""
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


def tertile_stats(values, hits, rets, higher_better):
    """按因子值三分位：返回 [ (组名, n, hit_rate, avg_ret), ... ] 与有利侧-不利侧 spread。"""
    n = len(values)
    if n < 9:
        return None
    order = sorted(range(n), key=lambda i: values[i])
    if higher_better:
        low_ids, high_ids = order[: n // 3], order[n - n // 3:]
    else:
        high_ids, low_ids = order[: n // 3], order[n - n // 3:]
    groups = []
    for label, ids in (("低值组(不利)", low_ids), ("高值组(有利)", high_ids)):
        if not ids:
            continue
        hr = sum(hits[i] for i in ids) / len(ids)
        ar = sum(rets[i] for i in ids) / len(ids)
        groups.append((label, len(ids), hr * 100.0, ar))
    spread = None
    if len(groups) == 2:
        spread = groups[1][2] - groups[0][2]  # 有利组 - 不利组
    return groups, spread


def main():
    conn = sqlite3.connect(DB)
    conn.row_factory = sqlite3.Row
    # 【2026-10-26 巡检 #6】只认**完整** run：原来取"最新一条"，而最新那条可能是
    # 零样本空跑或指标全空的半成品 —— 因子体检会拿一份没有结论的回测当基准去做归因。
    # 没有完整 run 就如实说没有，不拿不完整的那条顶上。
    run = conn.execute(
        "SELECT * FROM signal_backtest_run WHERE COALESCE(is_complete, 0) = 1 "
        "ORDER BY created_at DESC LIMIT 1"
    ).fetchone()
    if not run:
        print("没有**完整**的回测记录（样本≥30 且年化/总收益/最大回撤齐全）。")
        print("最近一条不完整的原因：")
        for r in conn.execute(
                "SELECT run_id, sample_count, incomplete_reason FROM signal_backtest_run "
                "ORDER BY created_at DESC LIMIT 3").fetchall():
            print("  %s · %s 笔 · %s" % (r[0], r[1], r[2] or "未判"))
        print("先跑一次完整回测：python qs.py signal-backtest")
        return 2
    run_id = run["run_id"]
    picks = conn.execute(
        "SELECT * FROM signal_backtest_pick WHERE run_id=? AND return_pct IS NOT NULL "
        "ORDER BY trade_date, code",
        (run_id,),
    ).fetchall()
    conn.close()
    if not picks:
        print("回测 %s 没有已结算明细" % run_id)
        return 2
    print("回测 %s：已结算 %d 笔" % (run_id, len(picks)))

    # 拉全部涉及标的历史 K 线（信号日往前缓冲）
    codes = sorted({re.sub(r"^(sh|sz|bj)", "", str(p["code"])) for p in picks})
    name_of = lambda c: ""
    bars, sources, failures = bt.fetch_history_bars(
        codes, str(run["start_date"]), str(run["end_date"]),
        name_of, ["sina", "tencent", "eastmoney"],
    )
    if failures:
        print("取数失败的标的（这些样本会缺失）：%s" % "、".join(failures))

    params_by_name = {}
    for nm in FACTOR_NAMES:
        spec = fl.get_factor(nm)
        params_by_name[nm] = dict(spec.params)

    rows = []  # 每笔: {code, date, ret, hit, factors:{name:value}}
    missing = 0
    for p in picks:
        code = re.sub(r"^(sh|sz|bj)", "", str(p["code"]))
        bars_for = bars.get(code)
        if not bars_for:
            missing += 1
            continue
        # 回测引擎是逐日推进、bars 只含截至当日的 K 线；体检是一次拉全区间，
        # 所以这里按信号日自行截窗，再显式过一遍 as-of 断言守住纪律。
        window = [b for b in bars_for if str(b.date) <= str(p["trade_date"])]
        fl.ensure_as_of(window, str(p["trade_date"]))
        if not window:
            missing += 1
            continue
        fv = {}
        for nm in FACTOR_NAMES:
            spec = fl.get_factor(nm)
            fv[nm] = fl.compute_one(spec, window, params_by_name[nm])
        rows.append({"code": code, "date": str(p["trade_date"]),
                     "ret": float(p["return_pct"]), "hit": int(p["hit"]), "f": fv})
    print("可用样本：%d / %d（缺 %d）" % (len(rows), len(picks), missing))

    lines = []
    lines.append("# 因子体检报告")
    lines.append("")
    lines.append("- 回测：`%s`（%s ~ %s），已结算 %d 笔，可用 %d 笔（缺 %d）"
                 % (run_id, run["start_date"], run["end_date"], len(picks), len(rows), missing))
    lines.append("- 生成时间：%s" % datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    lines.append("- 口径：在每笔的信号日用与信号层完全相同的因子算法现算因子值；"
                 "三分位看命中率（持有 %d 个交易日收益>0）与平均收益；IC=因子值与收益的 Spearman 秩相关。"
                 % int(run["hold_days"]))
    lines.append("")

    overall = sum(r["hit"] for r in rows) / len(rows) * 100.0
    lines.append("**全体基线命中率：%.1f%%**（样本 %d）" % (overall, len(rows)))
    lines.append("")

    for nm in FACTOR_NAMES:
        spec = fl.get_factor(nm)
        vals, hits, rets = [], [], []
        for r in rows:
            v = r["f"].get(nm)
            if v is None:
                continue
            vals.append(v); hits.append(r["hit"]); rets.append(r["ret"])
        if len(vals) < 9:
            lines.append("## %s（%s）" % (spec.label, nm))
            lines.append("有效样本 %d，不足 9 个，无法分组。".format(len(vals)))
            lines.append("")
            continue
        ic = spearman(vals, rets)
        tg = tertile_stats(vals, hits, rets, spec.higher_is_better)
        lines.append("## %s（%s，%s越好）" % (spec.label, nm,
                                            "大" if spec.higher_is_better else "小"))
        lines.append("")
        lines.append("| 分组 | n | 命中率 | 平均收益 |")
        lines.append("| --- | --- | --- | --- |")
        for label, n, hr, ar in tg[0]:
            lines.append("| %s | %d | %.1f%% | %.2f%% |" % (label, n, hr, ar))
        lines.append("")
        lines.append("- 有效样本：%d　IC（秩相关）：%s"
                     % (len(vals), "%.3f" % ic if ic is not None else "-"))
        spread = tg[1]
        if spread is None:
            verdict = "样本不足，无法判断"
        elif abs(spread) >= 8.0:
            verdict = "**有效（高低组命中率差 %.1f 个百分点，超过 8pp 阈值）**" % spread
        elif abs(spread) >= 3.0:
            verdict = "弱有效（差 %.1f 个百分点，3~8pp 区间）" % spread
        else:
            verdict = "**无明显区分度（差 %.1f 个百分点，接近噪音，建议降权或剔除）**" % spread
        lines.append("- 分组命中率差（有利组-不利组）：%s" %
                     ("%.1f 个百分点" % spread if spread is not None else "-"))
        lines.append("- 结论：%s" % verdict)
        lines.append("")

    lines.append("---")
    lines.append("## 结论与建议")
    lines.append("")
    lines.append("1. 因子是否有效看两件事：**高低组命中率差**（>=8pp 才算硬证据）和 **IC 方向**。")
    lines.append("2. 注意：这是全样本诊断，不是验证。定权重要用 walk-forward（前 60% 学权重、后 40% 验证），避免数据泄漏。")
    lines.append("3. 命中率低于基线且无区分度的因子，建议剔除或降权后再跑一次回测对比。")
    lines.append("")

    os.makedirs(LOGS, exist_ok=True)
    report = os.path.join(LOGS, "factor_health_%s.md" % datetime.now().strftime("%Y%m%d"))
    with open(report, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print("报告已写：%s" % report)
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
