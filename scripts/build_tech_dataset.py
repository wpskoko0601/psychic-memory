"""构建 2024-01 ~ 2026-10 全市场技术面训练集（含正确市值中性化）。

口径：
- 价格：adj_close = close * adj_factor（缺失退回 close）
- 标签：excess_10d = 未来10日复权收益 - 当日全池等权未来10日收益
- 中性化：log(total_mv+1) 单变量 Ridge(alpha=1.0) 取残差（与 canonical 一致）
- 按年份分块处理，控制内存峰值
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from feature_pipeline import compute_technical_indicators  # noqa: E402
from load_data import compute_forward_returns  # noqa: E402

DB = ROOT / "data" / "quant_data.db"
OUT = ROOT / "data" / "processed_data" / "training_tech_2024_2026.parquet"

FACTORS = [
    "mom_5", "mom_10", "mom_20", "mom_60",
    "ma_pos_5", "ma_pos_20",
    "vol_5", "vol_20", "vol_60",
    "rsi_14", "macd_hist", "bb_pos",
    "vol_ratio", "turnover",
]
# 重命名后的最终特征名（与既有训练集命名对齐）
FEATS = [
    "mom_5", "mom_10", "momentum_20", "mom_60",
    "ma_pos_5", "ma_position_20",
    "vol_5", "volatility_20", "vol_60",
    "rsi_14", "macd_hist", "bb_pos",
    "amount_ratio_5_20", "turnover",
]
NEUTRAL_TARGETS = ["momentum_20", "ma_position_20", "volatility_20", "amount_ratio_5_20"]
# 与既有训练集特征名对齐（compute_technical_indicators 输出名 -> 训练集特征名）
RENAME = {
    "mom_20": "momentum_20",
    "ma_pos_20": "ma_position_20",
    "vol_20": "volatility_20",
    "vol_ratio": "amount_ratio_5_20",
}

CHUNKS = [
    ("2024-01-01", "2024-12-31", "2023-08-01", "2025-01-20"),
    ("2025-01-01", "2025-12-31", "2024-10-01", "2026-01-20"),
    ("2026-01-01", "2026-10-31", "2025-10-01", "2026-11-20"),
]


def load_price(conn, start: str, end: str) -> pd.DataFrame:
    sql = (
        "SELECT trade_date, code, open, high, low, close, volume, amount "
        "FROM signal_quote WHERE trade_date >= ? AND trade_date <= ?"
    )
    df = pd.read_sql_query(sql, conn, params=(start, end))
    df["trade_date"] = pd.to_datetime(df["trade_date"])
    for c in ["open", "high", "low", "close", "volume", "amount"]:
        df[c] = pd.to_numeric(df[c], errors="coerce").astype("float32")
    return df


def attach_adj(conn, df: pd.DataFrame) -> pd.DataFrame:
    start = df["trade_date"].min().strftime("%Y-%m-%d")
    end = df["trade_date"].max().strftime("%Y-%m-%d")
    adj = pd.read_sql_query(
        "SELECT date AS trade_date, code, factor AS adj_factor FROM adj_factor "
        "WHERE date >= ? AND date <= ?",
        conn,
        params=(start, end),
    )
    adj["trade_date"] = pd.to_datetime(adj["trade_date"])
    adj["adj_factor"] = pd.to_numeric(adj["adj_factor"], errors="coerce").astype("float32")
    df = df.sort_values(["code", "trade_date"])
    adj = adj.sort_values(["code", "trade_date"])
    df = df.merge(adj, on=["code", "trade_date"], how="left")
    df["adj_factor"] = df.groupby("code")["adj_factor"].ffill()
    df["adj_close"] = (df["close"] * df["adj_factor"]).astype("float32")
    df["adj_close"] = df["adj_close"].fillna(df["close"])
    return df.drop(columns=["adj_factor"])


def neutralize_day(factor: np.ndarray, mcap: np.ndarray) -> np.ndarray:
    from sklearn.linear_model import Ridge

    out = factor.astype("float64").copy()
    ok = np.isfinite(factor) & np.isfinite(mcap)
    if ok.sum() < 30:
        return out
    x = np.log(mcap[ok] + 1.0).reshape(-1, 1)
    model = Ridge(alpha=1.0).fit(x, factor[ok])
    out[ok] = factor[ok] - model.predict(x)
    return out


def main() -> None:
    import sqlite3

    frames = []
    extra_cols: list[str] = []
    conn = sqlite3.connect(DB)
    for sample_start, sample_end, load_start, load_end in CHUNKS:
        print(f"[块] 样本 {sample_start}~{sample_end}", flush=True)
        px = load_price(conn, load_start, load_end)
        px = attach_adj(conn, px)
        px = compute_technical_indicators(px)
        px = compute_forward_returns(px, horizons=[10])
        px["excess_ret_10d"] = px["forward_ret_10d"] - px.groupby("trade_date")["forward_ret_10d"].transform("mean")
        px = px.rename(columns=RENAME)
        keep = ["trade_date", "code", "close"] + FEATS + ["excess_ret_10d"]
        px = px[[c for c in keep if c in px.columns]]

        px["trade_date"] = pd.to_datetime(px["trade_date"])
        sample = px[(px["trade_date"] >= sample_start) & (px["trade_date"] <= sample_end)].copy()
        for c in FEATS + ["excess_ret_10d"]:
            sample[c] = pd.to_numeric(sample[c], errors="coerce").astype("float32")

        mc = pd.read_sql_query(
            "SELECT trade_date, code, total_mv FROM daily_basic_v2 "
            "WHERE trade_date >= ? AND trade_date <= ?",
            conn,
            params=(sample_start, sample_end),
        )
        mc["trade_date"] = pd.to_datetime(mc["trade_date"])
        mc["total_mv"] = pd.to_numeric(mc["total_mv"], errors="coerce").astype("float32")
        sample = sample.merge(mc, on=["trade_date", "code"], how="left")

        for col in NEUTRAL_TARGETS:
            if col not in sample.columns:
                continue
            parts = []
            for _, day in sample.groupby("trade_date", sort=True):
                vals = neutralize_day(day[col].to_numpy(), day["total_mv"].to_numpy())
                parts.append(pd.Series(vals, index=day.index))
            neu = pd.concat(parts).sort_index().astype("float32")
            name = {"momentum_20": "mom_20_neutral",
                    "ma_position_20": "ma_pos_20_neutral",
                    "volatility_20": "vol_20_neutral",
                    "amount_ratio_5_20": "amount_ratio_5_20_neutral"}[col]
            sample[name] = neu
            if name not in extra_cols:
                extra_cols.append(name)

        cov = sample["total_mv"].notna().mean()
        print(f"  样本 {len(sample):,} 行 / {sample['trade_date'].nunique()} 日 / 市值覆盖 {cov:.1%}", flush=True)
        frames.append(sample.drop(columns=["close"]))
        del px, sample

    data = pd.concat(frames, ignore_index=True)
    data = data.dropna(subset=["excess_ret_10d"])
    data = data[data["trade_date"] >= "2024-01-01"]
    data["code"] = data["code"].astype("category")
    out_cols = ["trade_date", "code"] + FEATS + extra_cols + ["excess_ret_10d", "total_mv"]
    data = data[[c for c in out_cols if c in data.columns]]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    data.to_parquet(OUT, index=False)
    print(f"写出 {OUT}: {len(data):,} 行 · {data['trade_date'].nunique()} 日 · "
          f"{data['trade_date'].min().date()}~{data['trade_date'].max().date()}")
    print("特征非空率:")
    print(data[FEATS + extra_cols].notna().mean().round(3).to_string())
    print("标签分位:", np.round(np.nanpercentile(data["excess_ret_10d"], [1, 5, 50, 95, 99]), 4))
    conn.close()


if __name__ == "__main__":
    main()
