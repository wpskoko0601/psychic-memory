#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""backfill_gate_history.py —— 用全市场日线回填逐日市场状态

为什么需要：前向台账要按闸门分组对账（trade 日的超额 vs watch 日的超额），
但 market_gate.json 只存当日一份，历史没有。shadow_quote 有 2026-03 起的全市场
日线，可以一次算完所有日子，不必等它一天一天攒。

口径与生产完全一致：调用 scripts/market_state.py 的同一套函数，不重写公式。

产出：data/flags/market_gate_history.json
    {"2026-11-27": {"breadth": 0.9593, "dispersion": 0.069, "n": 4353, "action": "trade"}, ...}

用法：
    python scripts/backfill_gate_history.py            # 回填并打印统计
    python scripts/backfill_gate_history.py --dry-run  # 只打印，不落盘
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from market_state import gate_action, load_quotes, states_from_frame  # noqa: E402

DB_PATH = ROOT / "data" / "quant_data.db"
OUT = ROOT / "data" / "flags" / "market_gate_history.json"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    df = load_quotes(DB_PATH, "2026-01-01", date.today().isoformat())
    if df is None or df.empty:
        print("[回填] shadow_quote 无数据")
        return 1
    states = states_from_frame(df)
    if not states:
        print("[回填] 有效交易日为 0（每日样本不足 500 只）")
        return 1

    hist = {}
    for d in sorted(states):
        s = states[d]
        hist[d] = {
            "breadth": round(s["breadth"], 4),
            "dispersion": round(s["dispersion"], 4),
            "n": s["n"],
            "action": gate_action(s["breadth"]),
        }

    n_trade = sum(1 for v in hist.values() if v["action"] == "trade")
    n_watch = sum(1 for v in hist.values() if v["action"] == "watch")
    print(f"[回填] 覆盖 {len(hist)} 个交易日（{min(hist)} ~ {max(hist)}）")
    print(f"[回填] trade {n_trade} 日 / watch {n_watch} 日 "
          f"（trade 占比 {n_trade / len(hist):.1%}）")
    print("[回填] 最近 5 日：")
    for d in sorted(hist)[-5:]:
        v = hist[d]
        print(f"   {d}  {v['action']:5s}  breadth {v['breadth']:.3f}  disp {v['dispersion']:.4f}  n {v['n']}")

    if args.dry_run:
        print("[回填] --dry-run，未落盘")
        return 0

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(hist, ensure_ascii=False, indent=2, sort_keys=True), encoding="utf-8")
    print(f"[回填] 已写 {OUT}（{OUT.stat().st_size / 1024:.1f} KB）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
