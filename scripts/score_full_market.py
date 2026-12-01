"""全市场打分（预演/生产共用）：用三年技术面排名模型给全部 A 股打分。

口径：
- 特征：与训练集一致（14 个技术因子 + 4 个市值中性化 + total_mv）
- 价格：adj_close = close × adj_factor（前向填充）
- 市值：daily_basic_v2（PIT 股本 × 收盘，亿元）
- 过滤：北交所/科创板（代码 4/8 开头、688）、ST、股价<3 元、股价≥100 元、成交额<3000 万
- 输出：全市场评分 parquet + 当日 Top50 / 负面清单 json

用法：
    python scripts/score_full_market.py --date 2026-10-30
    python scripts/score_full_market.py                # 默认库内最新交易日
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.linear_model import Ridge

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from feature_pipeline import compute_technical_indicators  # noqa: E402

DB = ROOT / "data" / "quant_data.db"
MODEL_DIR = ROOT / "src" / "models"
OUT_DIR = ROOT / "data" / "processed_data"

NEUTRAL_TARGETS = {
    "momentum_20": "mom_20_neutral",
    "ma_position_20": "ma_pos_20_neutral",
    "volatility_20": "vol_20_neutral",
    "amount_ratio_5_20": "amount_ratio_5_20_neutral",
}
RENAME = {
    "mom_20": "momentum_20",
    "ma_pos_20": "ma_position_20",
    "vol_20": "volatility_20",
    "vol_ratio": "amount_ratio_5_20",
}


def load_model(path: Path | None) -> tuple[object, list[str]]:
    if path is None:
        metas = sorted(MODEL_DIR.glob("lgb_tech_rank_*_meta.json"))
        path = MODEL_DIR / json.loads(metas[-1].read_text(encoding="utf-8"))["model_file"]
    meta_path = path.with_name(path.stem + "_meta.json")
    feats = json.loads(meta_path.read_text(encoding="utf-8"))["features"]
    return joblib.load(path), feats


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", default=None)
    ap.add_argument("--model", default=None)
    args = ap.parse_args()

    conn = sqlite3.connect(DB)
    target = args.date or conn.execute(
        "SELECT MAX(trade_date) FROM signal_quote").fetchone()[0]
    target = str(target)
    print(f"打分日期：{target}")

    dates = [r[0] for r in conn.execute(
        "SELECT DISTINCT trade_date FROM signal_quote WHERE trade_date<=? ORDER BY trade_date DESC LIMIT 160",
        (target,))]
    start = min(dates)
    px = pd.read_sql_query(
        "SELECT trade_date, code, name, open, high, low, close, volume, amount FROM signal_quote "
        "WHERE trade_date>=? AND trade_date<=?", conn, params=(start, target))
    adj = pd.read_sql_query(
        "SELECT date AS trade_date, code, factor FROM adj_factor WHERE date>=? AND date<=?",
        conn, params=(start, target))
    conn.close()

    px["trade_date"] = px["trade_date"].astype(str)
    adj["trade_date"] = adj["trade_date"].astype(str)
    px = px.merge(adj, on=["trade_date", "code"], how="left").sort_values(["code", "trade_date"])
    for c in ("open", "high", "low", "close", "volume", "amount"):
        px[c] = pd.to_numeric(px[c], errors="coerce")
    px["factor"] = px.groupby("code")["factor"].ffill()
    px["adj_close"] = (px["close"] * px["factor"]).fillna(px["close"])
    px = compute_technical_indicators(px).rename(columns=RENAME)

    day = px[px["trade_date"] == target].copy()
    if day.empty:
        raise SystemExit("当日无行情")
    print(f"当日行情 {len(day)} 只，特征行 {len(day)}")

    mcap = pd.read_sql_query(
        "SELECT code, total_mv FROM daily_basic_v2 WHERE trade_date=?", 
        sqlite3.connect(DB), params=(target,))
    day = day.merge(mcap, on="code", how="left")
    print(f"市值覆盖 {day['total_mv'].notna().mean():.1%}")

    for src, dst in NEUTRAL_TARGETS.items():
        vals = day[src].to_numpy(dtype="float64")
        m = day["total_mv"].to_numpy(dtype="float64")
        out = vals.copy()
        ok = np.isfinite(vals) & np.isfinite(m)
        if ok.sum() >= 30:
            x = np.log(m[ok] + 1).reshape(-1, 1)
            model = Ridge(alpha=1.0).fit(x, vals[ok])
            out[ok] = vals[ok] - model.predict(x)
        day[dst] = out

    rank_model, feats = load_model(Path(args.model) if args.model else None)
    missing = [f for f in feats if f not in day.columns]
    if missing:
        raise SystemExit(f"特征缺失：{missing}")
    day["score"] = rank_model.predict(day[feats].astype("float32"))
    day["pct"] = day["score"].rank(pct=True) * 100

    # 准入规则（与系统既有四规则一致，另加价格下限与成交额下限）
    is_bj = day["code"].str.startswith(("4", "8"))
    is_kc = day["code"].str.startswith("688")
    is_st = day["name"].fillna("").str.contains("ST")
    tradable = (~is_bj) & (~is_kc) & (~is_st) & (day["close"] >= 3) & (day["close"] < 100) & (day["amount"] >= 3e7)
    pool = day[tradable].copy()
    print(f"准入后 {len(pool)} 只（原始 {len(day)}，剔北交所/科创/ST/价格/成交额）")

    pool = pool.sort_values("score", ascending=False).reset_index(drop=True)
    out_path = OUT_DIR / f"full_market_scores_{target}.parquet"
    base = ["trade_date", "code", "name", "close", "total_mv", "score", "pct"]
    save_cols = base + [f for f in feats if f not in base]
    pool[[c for c in save_cols if c in pool.columns]].to_parquet(out_path, index=False)

    top = pool.head(50)[["code", "name", "close", "total_mv", "score", "pct"]]
    neg = pool.tail(int(len(pool) * 0.3))[["code", "name", "close", "total_mv", "score", "pct"]]
    payload = {
        "tradeDate": target,
        "model": rank_model.__class__.__name__,
        "universe_raw": int(len(day)),
        "universe_tradable": int(len(pool)),
        "score_pct_range": [round(float(pool["pct"].min()), 1), round(float(pool["pct"].max()), 1)],
        "top50": top.round(4).to_dict("records"),
        "negative_list_size": int(len(neg)),
        "negative_list_codes": neg["code"].tolist(),
    }
    out_json = OUT_DIR / f"full_market_scores_{target}.json"
    out_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"写出 {out_path.name} / {out_json.name}")
    print("\nTop 10:")
    print(top.head(10).to_string(index=False))
    print("\n评分分布分位(百分位):", np.round(np.percentile(pool["pct"], [1, 10, 25, 50, 75, 90, 99]), 1))


if __name__ == "__main__":
    main()
