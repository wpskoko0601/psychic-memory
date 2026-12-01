"""组合层回测（滚动样本外预测 + 10 日持有 + 交易成本）。

规则：
- 每 10 个交易日换仓一次，等权持有 K 只，持满 10 个交易日
- 收益用真实复权价：ret10 = adj_close(t+10)/adj_close(t) - 1，按市场交易日对齐
- 成本：每次换仓按「新增标的比例」双边各收 0.1%（合计约 0.2% 全额换手）
- 基准：当日全池等权买入持有 10 日
- 对照：全池 / 剔除市值后 20% / 再加价格≥3 元
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "processed_data"
DB = ROOT / "data" / "quant_data.db"
PREDS = DATA / "tech_wf_preds.parquet"
COST_SIDE = 0.001  # 单边 0.1%


def build_returns(start: str, end: str) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    conn = sqlite3.connect(DB)
    px = pd.read_sql_query(
        "SELECT trade_date, code, close, amount FROM signal_quote WHERE trade_date>=? AND trade_date<=?",
        conn, params=(start, end))
    adj = pd.read_sql_query(
        "SELECT date AS trade_date, code, factor FROM adj_factor WHERE date>=? AND date<=?",
        conn, params=(start, end))
    conn.close()
    px["trade_date"] = px["trade_date"].astype(str)
    adj["trade_date"] = adj["trade_date"].astype(str)
    px = px.merge(adj, on=["trade_date", "code"], how="left").sort_values(["code", "trade_date"])
    px["factor"] = px.groupby("code")["factor"].ffill().fillna(1.0)
    px["adj_close"] = px["close"] * px["factor"]

    dates = sorted(px["trade_date"].unique())
    close = px.pivot_table(index="trade_date", columns="code", values="adj_close").reindex(dates)
    amount = px.pivot_table(index="trade_date", columns="code", values="amount").reindex(dates)
    ret10 = close.shift(-10) / close - 1
    return ret10, close, amount


def metrics(series: pd.Series, label: str) -> dict:
    eq = (1 + series).cumprod()
    years = len(series) * 10 / 244
    ann = eq.iloc[-1] ** (1 / years) - 1 if years > 0 else np.nan
    vol = series.std() * np.sqrt(244 / 10)
    mdd = float((eq / eq.cummax() - 1).min())
    return {
        "label": label, "periods": int(len(series)),
        "total": round(float(eq.iloc[-1] - 1), 4),
        "annual": round(float(ann), 4),
        "vol": round(float(vol), 4),
        "sharpe": round(float(ann / vol), 2) if vol > 0 else np.nan,
        "max_dd": round(mdd, 4),
        "win_rate": round(float((series > 0).mean()), 3),
        "avg_per_10d": round(float(series.mean()), 4),
    }


def run(preds: pd.DataFrame, ret10: pd.DataFrame, close: pd.DataFrame, amount: pd.DataFrame,
        k: int, filt: str, long_short: bool = False) -> dict:
    dates = sorted(ret10.index)
    pos = {d: i for i, d in enumerate(dates)}
    rebal = [d for d in dates if pos[d] + 10 < len(dates) and d in preds["trade_date"].values][::10]
    rets, bench, prev, used = [], [], set(), []
    turnovers = []
    for d in rebal:
        day = preds[preds["trade_date"] == d].copy()
        if filt != "all":
            day = day[day["total_mv"] >= day["total_mv"].quantile(0.2)]
        if filt == "price3":
            ok = close.loc[d]
            day = day[day["code"].map(ok.to_dict()).fillna(0) >= 3]
        if len(day) < k + 5:
            continue
        top = day.nlargest(k, "pred")["code"].tolist()
        r = ret10.loc[d, top].dropna()
        if len(r) < k * 0.6:
            continue
        e = ret10.loc[d].dropna()
        bench_r = float(e.mean())
        gross = float(r.mean())
        turn = 1.0 if not prev else 1 - len(set(top) & prev) / k
        cost = turn * COST_SIDE * 2
        rets.append(gross - cost)
        bench.append(bench_r)
        turnovers.append(turn)
        used.append(d)
        prev = set(top)

    s = pd.Series(rets, index=used)
    b = pd.Series(bench, index=used)
    out_excess = metrics(s - b, f"{filt}·K{k}·超额")
    out_abs = metrics(s, f"{filt}·K{k}·绝对")
    out_abs["bench_annual"] = round(float((1 + b).cumprod().iloc[-1] ** (244.0 / (10 * len(b))) - 1), 4)
    out_abs["avg_turnover"] = round(float(np.mean(turnovers)), 3)
    out_excess.update({k2: out_abs[k2] for k2 in ("annual", "max_dd", "sharpe", "bench_annual", "avg_turnover")})
    out_excess["label"] = f"{filt}·K{k}"
    return out_excess


def main() -> None:
    preds = pd.read_parquet(PREDS)
    preds["trade_date"] = preds["trade_date"].astype(str)
    start = preds["trade_date"].min()
    ret10, close, amount = build_returns("2024-06-24", "2026-11-20")
    print(f"预测区间 {start} ~ {preds['trade_date'].max()}，交易日 {ret10.shape[0]}，股票 {ret10.shape[1]}")

    rows = []
    for filt in ("all", "mcap", "price3"):
        for k in (10, 20, 30):
            rows.append(run(preds, ret10, close, amount, k, filt))
    tab = pd.DataFrame(rows)[["label", "periods", "annual", "sharpe", "max_dd", "win_rate",
                              "avg_per_10d", "bench_annual", "avg_turnover"]]
    print(tab.to_string(index=False))

    # 头部 vs 尾部多空（全池，K20）
    dates = sorted(ret10.index)
    rebal = [d for d in dates if d in preds["trade_date"].values][::10]
    ls = []
    for d in rebal:
        day = preds[preds["trade_date"] == d].copy()
        if len(day) < 100:
            continue
        hi = day[day["total_mv"] >= day["total_mv"].quantile(0.2)].nlargest(20, "pred")["code"].tolist()
        lo = day[day["total_mv"] >= day["total_mv"].quantile(0.2)].nsmallest(20, "pred")["code"].tolist()
        r = ret10.loc[d]
        ls.append(float(r[hi].mean() - r[lo].mean()))
    ls_s = pd.Series(ls)
    print("\n多空（头部 20 − 尾部 20，剔除最小 20% 市值）:", metrics(ls_s, "多空"))

    DATA.joinpath("tech_portfolio_backtest.json").write_text(
        json.dumps({"table": tab.to_dict("records"), "long_short": metrics(ls_s, "多空")},
                   ensure_ascii=False, indent=2), encoding="utf-8")
    print("报告：data/processed_data/tech_portfolio_backtest.json")


if __name__ == "__main__":
    main()
