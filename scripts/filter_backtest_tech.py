"""过滤器回测：不选股，只剔除模型评分最差的一档，看剩余等权组合能否跑赢全市场等权。

调仓：每 10 个交易日一次，持满 10 个交易日，收益用复权价实测。
成本：按名单变动比例，双边各 0.1%。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from portfolio_backtest_tech import build_returns  # noqa: E402

DATA = ROOT / "data" / "processed_data"
PREDS = DATA / "tech_wf_preds.parquet"
COST_SIDE = 0.001


def annual(r: pd.Series) -> float:
    return float((1 + r).cumprod().iloc[-1] ** (244.0 / (10 * len(r))) - 1)


def stats(s: pd.Series, rule: str) -> dict:
    vol = float(s.std() * np.sqrt(244 / 10))
    eq = (1 + s).cumprod()
    return {
        "rule": rule, "periods": int(len(s)),
        "annual": round(annual(s), 4),
        "vol": round(vol, 4),
        "sharpe": round(annual(s) / vol, 2) if vol else np.nan,
        "max_dd": round(float((eq / eq.cummax() - 1).min()), 4),
        "win_rate": round(float((s > 0).mean()), 3),
        "avg_10d": round(float(s.mean()), 4),
    }


def main() -> None:
    preds = pd.read_parquet(PREDS)
    preds["trade_date"] = preds["trade_date"].astype(str)
    ret10, _, _ = build_returns("2024-06-24", "2026-11-20")
    dates = sorted(ret10.index)
    rebal = [d for d in dates if d in preds["trade_date"].values][::10]

    rows = []
    for cut in (0.1, 0.2, 0.3, 0.4, 0.5, 0.6):
        rets, prev, used = [], set(), []
        for d in rebal:
            day = preds[preds["trade_date"] == d].dropna(subset=["pred"])
            if len(day) < 200:
                continue
            keep = day.loc[day["pred"] > day["pred"].quantile(cut), "code"].tolist()
            r = ret10.loc[d, keep].dropna()
            if len(r) < len(keep) * 0.85:
                continue
            cur = set(keep)
            turn = 1.0 if not prev else len(cur ^ prev) / max(len(cur), 1) / 2
            rets.append(float(r.mean()) - turn * COST_SIDE * 2)
            used.append(d)
            prev = cur
        s = pd.Series(rets, index=used)
        row = stats(s, f"剔除最差 {int(cut * 100)}%")
        by_year = {str(y): round(float(((1 + g).cumprod().iloc[-1]) ** (244.0 / (10 * len(g))) - 1), 3)
                   for y, g in s.groupby(pd.to_datetime(s.index).year)}
        row["by_year"] = by_year
        rows.append(row)

    bench, used_b = [], []
    for d in rebal:
        e = ret10.loc[d].dropna()
        if len(e) > 200:
            bench.append(float(e.mean()))
            used_b.append(d)
    rows.append(stats(pd.Series(bench, index=used_b), "全市场等权（基准）"))

    tab = pd.DataFrame(rows)
    print(tab.to_string(index=False))
    (DATA / "tech_filter_backtest.json").write_text(
        json.dumps(tab.to_dict("records"), ensure_ascii=False, indent=2), encoding="utf-8")
    print("报告：data/processed_data/tech_filter_backtest.json")


if __name__ == "__main__":
    main()
