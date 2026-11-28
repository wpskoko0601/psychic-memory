#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""risk_guard.py —— 组合风险闸（回撤熔断 + 行业暴露）

为什么要有这一步（2026-11-27 1.1.170）
------------------------------------
此前系统只有「选什么」，没有「能不能继续开仓」：
  · 单行业暴露不设限 → 一次行情切换可以把 5 只全押在同一板块；
  · 回撤不设熔断   → 策略失效期（如本次实测 IC 反向）会一路开新仓亏下去。
两件事都不该等到人工发现。本脚本每日盘后算一遍，超限就写 flag + 走现有告警通道，
**不改前端、不加页面**（用户明确不接受继续堆界面）。

指标口径（诚实说明，不假装精确）
------------------------------
  净值序列：ui/_cache/forward/index.csv 的 avg_net_return 按日累乘。
    这是「每日一笔、持有 5 日」的近似净值——持有期重叠导致它并非严格可交易净值，
    只用来看趋势与回撤量级，不能当作业绩披露。
  回撤：该近似净值的 peak-to-current。
  行业暴露：最新一日 daily_selection 前 10 名的申万一级行业分布（as-of 当日）。

用法：
    python scripts/risk_guard.py            # 算一遍，超限写 flag + 告警
    python scripts/risk_guard.py --json     # 只输出 JSON
    python scripts/risk_guard.py --force    # 忽略冷却，强制告警
"""
from __future__ import annotations

import argparse
import csv
import json
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path

PROJ = Path(__file__).resolve().parent.parent
DB = PROJ / "data" / "quant_data.db"
FWD_INDEX = PROJ / "ui" / "_cache" / "forward" / "index.csv"
FLAG_DIR = PROJ / "data" / "flags"
FLAG = FLAG_DIR / "risk.json"
NOTIFY = PROJ / "scripts" / "notify.py"

MAX_DRAWDOWN = 0.15      # 组合回撤熔断线
MAX_INDUSTRY = 0.30      # 单行业暴露上限
MIN_RECORDS = 20         # 非重叠样本少于这么多，不做熔断判定（只观察）
HOLD_GAP_DAYS = 7        # 非重叠判定：与上一笔的自然日间隔（覆盖 5 个交易日 + 周末）


def non_overlapping(series: list[tuple[str, float]]) -> list[tuple[str, float]]:
    """只保留持有期不重叠的样本。

    前向台账每日记一笔「持有 5 日」，相邻记录共享 4 天行情。直接把它们累乘，
    等于把同一段下跌重复计 5 次——实测 12 笔累乘得出 −45.7% 的假回撤（同期
    台账平均超额其实是 +0.78%）。所以回撤只能在不重叠样本上算。
    """
    out = []
    last_dt = None
    from datetime import date as _date
    for d, r in series:
        try:
            dt = _date.fromisoformat(d)
        except ValueError:
            continue
        if last_dt is None or (dt - last_dt).days >= HOLD_GAP_DAYS:
            out.append((d, r))
            last_dt = dt
    return out


def read_forward() -> list[tuple[str, float]]:
    if not FWD_INDEX.exists():
        return []
    rows: dict[str, float] = {}
    for enc in ("utf-8-sig", "utf-8"):
        try:
            with open(FWD_INDEX, encoding=enc) as f:
                for r in csv.DictReader(f):
                    d = (r.get("date") or "").strip()
                    v = (r.get("avg_net_return") or "").strip()
                    if not d or v in ("", "nan", "None"):
                        continue
                    try:
                        rows[d] = float(v)
                    except ValueError:
                        continue
            break
        except UnicodeDecodeError:
            continue
    return sorted(rows.items())


def approx_nav(series: list[tuple[str, float]]) -> tuple[list[float], float, float]:
    """累乘近似净值，返回 (净值序列, 当前回撤, 历史最大回撤)"""
    nav = 1.0
    out = [1.0]
    for _, r in series:
        nav *= (1 + r)
        out.append(nav)
    peak = 1.0
    max_dd = 0.0
    cur_dd = 0.0
    for v in out:
        peak = max(peak, v)
        dd = 1 - v / peak if peak > 0 else 0.0
        max_dd = max(max_dd, dd)
        cur_dd = dd
    return out, cur_dd, max_dd


def industry_exposure() -> dict:
    """最新一日集成荐股前 10 名的申万一级行业分布"""
    conn = sqlite3.connect(str(DB))
    try:
        row = conn.execute("SELECT MAX(trade_date) FROM daily_selection").fetchone()
        if not row or not row[0]:
            return {"date": None, "top": None, "share": None, "n": 0}
        date = row[0]
        picks = conn.execute(
            "SELECT code FROM daily_selection WHERE trade_date=? ORDER BY rank LIMIT 10",
            (date,)).fetchall()
        if not picks:
            return {"date": date, "top": None, "share": None, "n": 0}
        codes = [p[0] for p in picks]
        ind = {}
        for code in codes:
            r = conn.execute(
                "SELECT industry_sw1 FROM stock_industry WHERE code=? AND trade_date<=? "
                "ORDER BY trade_date DESC LIMIT 1", (code, date)).fetchone()
            ind[code] = (r[0] if r and r[0] else "未知")
        counts: dict[str, int] = {}
        for v in ind.values():
            counts[v] = counts.get(v, 0) + 1
        top = max(counts, key=counts.get)
        share = counts[top] / len(codes)
        return {"date": date, "top": top, "share": share, "n": len(codes),
                "dist": sorted(counts.items(), key=lambda x: -x[1])}
    finally:
        conn.close()


def notify(title: str, body: str, kind: str = "warn") -> None:
    py = PROJ / ".venv312" / "Scripts" / "python.exe"
    if not py.exists():
        py = Path(sys.executable)
    try:
        subprocess.run([str(py), str(NOTIFY), title, body, kind],
                       cwd=str(PROJ), capture_output=True, timeout=60)
    except Exception:
        pass


def main() -> int:
    ap = argparse.ArgumentParser(description="组合风险闸（回撤 + 行业暴露）")
    ap.add_argument("--json", action="store_true", help="只输出 JSON")
    ap.add_argument("--force", action="store_true", help="忽略状态未变，强制告警")
    args = ap.parse_args()

    series = read_forward()
    nonov = non_overlapping(series)
    cur_dd, max_dd = 0.0, 0.0
    dd_valid = len(nonov) >= MIN_RECORDS
    if dd_valid:
        _, cur_dd, max_dd = approx_nav(nonov)

    expo = industry_exposure()

    dd_breach = dd_valid and cur_dd >= MAX_DRAWDOWN
    ind_breach = expo["share"] is not None and expo["share"] > MAX_INDUSTRY

    reasons = []
    if dd_breach:
        reasons.append(f"组合回撤 {cur_dd:.1%} ≥ 熔断线 {MAX_DRAWDOWN:.0%}（非重叠样本 {len(nonov)} 笔，历史最大 {max_dd:.1%}）")
    if ind_breach:
        reasons.append(f"单行业暴露 {expo['share']:.0%}（{expo['top']}）> 上限 {MAX_INDUSTRY:.0%}")

    state = "HALT" if dd_breach else ("WARN_INDUSTRY" if ind_breach else "OK")
    stats = {}
    if series:
        vals = [r for _, r in series]
        stats = {
            "n": len(vals),
            "mean": round(sum(vals) / len(vals), 4),
            "worst": round(min(vals), 4),
            "best": round(max(vals), 4),
            "win_rate": round(sum(1 for v in vals if v > 0) / len(vals), 3),
        }
    result = {
        "checked_at": datetime.now().isoformat(timespec="seconds"),
        "state": state,
        "settled_records": len(series),
        "non_overlapping_samples": len(nonov),
        "drawdown_valid": dd_valid,
        "drawdown_current": round(cur_dd, 4),
        "drawdown_max": round(max_dd, 4),
        "max_drawdown_limit": MAX_DRAWDOWN,
        "per_trade_stats": stats,
        "industry": expo,
        "max_industry_limit": MAX_INDUSTRY,
        "reasons": reasons,
        "note": (f"回撤只在不重叠样本上计（相邻记录相差 ≥{HOLD_GAP_DAYS} 天）；"
                 "持有期重叠时累乘会重复计入同一段行情，实测造成过 -45.7% 的假回撤"),
    }
    if not dd_valid:
        result["drawdown_note"] = (f"非重叠样本 {len(nonov)} 笔 < {MIN_RECORDS}，"
                                   "回撤不参与熔断判定（只作观察）")

    FLAG_DIR.mkdir(parents=True, exist_ok=True)
    prev = {}
    if FLAG.exists():
        try:
            prev = json.loads(FLAG.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    FLAG.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    line = (f"风险闸 {state}：回撤 {('%.1f%%（样本 %d 笔非重叠）' % (cur_dd * 100, len(nonov))) if dd_valid else '样本不足 %d/%d 笔，不判' % (len(nonov), MIN_RECORDS)}"
            f" · 行业首位 {expo['top'] or '—'} {('%.0f%%' % (expo['share'] * 100)) if expo['share'] is not None else '—'}")
    print(line)
    for r in reasons:
        print("  - " + r)

    # 只在状态变化（或 --force）时告警，避免每天重复轰炸
    if reasons and (args.force or prev.get("state") != state):
        notify(f"合纵量化风险闸：{state}", "；".join(reasons) + f"（{FLAG}）", "warn")
        print("  → 已发送告警")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
