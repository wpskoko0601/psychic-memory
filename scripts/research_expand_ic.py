#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""research_expand_ic.py —— 扩样本 ICM 判定（研究用，不进生产链）

为什么做
--------
生产训练只用了 2026-07~11 的 80 个交易日截面，IC 在 0 附近摆动无法判定。
库里 2024、2025 两年是全市场完整数据（日均 4274 / 4389 只、各 242 个交易日），
一直没被用。本脚本把这两年（加 2026 前段）按**同一套特征实现**重算一遍，
训练一个干净基线，用 purged 日频 IC 判断「基础技术因子到底有没有超额」。

口径与生产严格一致
------------------
  · 复权价（attach_adj_close）
  · 技术指标（feature_pipeline.compute_technical_indicators）
  · 剔除绝对量级伪因子（drop_absolute_scale_cols）
  · 标签 = forward_ret_H（复权），excess = 标签 − 当日全池等权均值

区别（研究用，不是生产）
------------------------
  · 不含财务/估值因子（daily_fundamental 只有 2026 年 277 只，跨年不可用）
  · 不做行业/市值中性化（daily_basic 只覆盖 2026-07 之后）
  → 结论只对「技术因子本身」负责，不外推到基本面模型。

用法：
    python scripts/research_expand_ic.py --build          # 分年重算特征并缓存
    python scripts/research_expand_ic.py --verdict        # 合并 → 训练 → 判定
"""
from __future__ import annotations

import argparse
import gc
import json
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from load_data import (  # noqa: E402
    load_price_data, attach_adj_close, compute_technical_indicators,
    compute_forward_returns, drop_absolute_scale_cols,
)

DATA = ROOT / "data" / "processed_data"
RESEARCH_DIR = DATA / "research_wide"
RESEARCH_DIR.mkdir(parents=True, exist_ok=True)

HORIZONS = (5, 10, 20)
YEARS = ("2024", "2025", "2026")          # 2023 年日均仅 2138 只、最少 97 → 不完整，弃用
LOOKBACK_START = {                        # 每年多取 90 天，保证 rolling 窗口不缺口
    "2024": "2023-10-01", "2025": "2024-10-01", "2026": "2025-10-01",
}


def build_one(year: str) -> Path:
    t0 = time.time()
    start, end = f"{year}-01-01", f"{year}-12-31"
    out = RESEARCH_DIR / f"feat_{year}.parquet"
    print(f"\n=== 构建 {year}（lookback {LOOKBACK_START[year]} → {end}）===")

    px = load_price_data(LOOKBACK_START[year], end)
    if px.empty:
        raise RuntimeError(f"{year} 无行情")
    px = attach_adj_close(px, LOOKBACK_START[year], end)
    px = compute_technical_indicators(px)
    px, dropped = drop_absolute_scale_cols(px)
    px = compute_forward_returns(px, list(HORIZONS))

    # 只保留当年样本（lookback 段只用于算指标）
    px = px[px["trade_date"] >= pd.Timestamp(start)]

    keep = ["code", "trade_date", "close", "adj_close"] + \
           [f"forward_ret_{h}d" for h in HORIZONS] + \
           [c for c in px.columns if c not in
            ("code", "trade_date", "close", "adj_close", "open", "high", "low",
             "volume", "amount", "factor", "name", "industry_sw1", "total_mv")
            and not c.startswith("forward_ret")]
    px = px[keep]
    px.to_parquet(out, index=False, compression="zstd")
    print(f"  {year}: {len(px):,} 行 / {px['code'].nunique()} 只 / "
          f"{px['trade_date'].nunique()} 日 / {len(keep)} 列 → {out.name} "
          f"（{out.stat().st_size/2**20:.0f} MB，{time.time()-t0:.0f}s）")
    del px
    gc.collect()
    return out


def load_all() -> pd.DataFrame:
    frames = []
    for y in YEARS:
        p = RESEARCH_DIR / f"feat_{y}.parquet"
        if not p.exists():
            raise RuntimeError(f"缺少 {p}，先跑 --build")
        frames.append(pd.read_parquet(p))
        print(f"  载入 {y}: {len(frames[-1]):,} 行")
    df = pd.concat(frames, ignore_index=True)
    del frames
    gc.collect()
    return df


def add_excess(df: pd.DataFrame, h: int) -> pd.DataFrame:
    fwd = f"forward_ret_{h}d"
    df[f"excess_{h}d"] = df[fwd] - df.groupby("trade_date")[fwd].transform("mean")
    return df


def daily_ic(pred: np.ndarray, y: np.ndarray, dates: np.ndarray, min_pool=30):
    from scipy.stats import spearmanr
    s = pd.DataFrame({"p": pred, "y": y, "d": dates}).dropna()
    ics = []
    for _, g in s.groupby("d"):
        if len(g) < min_pool:
            continue
        ic = spearmanr(g["p"], g["y"])[0]
        if not np.isnan(ic):
            ics.append(float(ic))
    if not ics:
        return float("nan"), float("nan"), 0
    return float(np.mean(ics)), float(np.std(ics, ddof=1)), len(ics)


def verdict() -> int:
    import lightgbm as lgb
    from scipy.stats import spearmanr

    print("\n=== 合并三年 ===")
    df = load_all()
    print(f"总计 {len(df):,} 行 / {df['code'].nunique()} 只 / "
          f"{df['trade_date'].nunique()} 个交易日 / "
          f"{df['trade_date'].min().date()} ~ {df['trade_date'].max().date()}")

    TARGET_H = 10
    df = add_excess(df, TARGET_H)
    df = df.dropna(subset=[f"excess_{TARGET_H}d"]).copy()

    feats = [c for c in df.columns if c not in
             ("code", "trade_date", "close", "adj_close", "amount", "liq") + tuple(f"forward_ret_{h}d" for h in HORIZONS)
             and not c.startswith("excess_")
             and not c.startswith("forward_ret")
             and pd.api.types.is_numeric_dtype(df[c])]
    # 覆盖率闸：与生产一致的 50%
    feats = [c for c in feats if df[c].notna().mean() >= 0.5]
    print(f"可用技术特征 {len(feats)} 个: {feats}")
    if len(feats) < 5:
        print("特征太少，无法判定")
        return 2

    df["y"] = df[f"excess_{TARGET_H}d"]
    df["d"] = df["trade_date"].dt.strftime("%Y-%m-%d")

    # 流动性分位在**全样本**上按日计算（2026-11-27 修正：此前只在留出段上算、
    # 且先剔科创再排名，导致可交易口径的超额被低估 7 倍：+0.14% → +1.07%）
    import sqlite3 as _sq
    _con = _sq.connect(str(ROOT / "data" / "quant_data.db"))
    _amt = pd.read_sql_query(
        "select trade_date, code, amount from signal_quote where trade_date>='2024-01-01'", _con)
    _con.close()
    _amt["trade_date"] = pd.to_datetime(_amt["trade_date"])
    df = df.merge(_amt, on=["code", "trade_date"], how="left")
    df["liq"] = df.groupby("d")["amount"].rank(pct=True)

    print("\n=== 单因子日频 IC（全样本，日截面 ≥30 只）===")
    single = []
    for c in feats:
        m, s, n = daily_ic(df[c].values, df["y"].values, df["d"].values)
        single.append((c, m, s, n))
    for c, m, s, n in sorted(single, key=lambda x: -abs(x[1])):
        print(f"  {c:16s} IC {m:+.4f}  std {s:.4f}  {n} 日")

    # 训练 2024-2025，留出 2026（purge 10 日）
    days = sorted(df["d"].unique())
    train_days = [d for d in days if not d.startswith("2026")]
    test_days = [d for d in days if d.startswith("2026")]
    train_days = train_days[:-TARGET_H]           # purge
    tr = df[df["d"].isin(train_days)]
    te = df[df["d"].isin(test_days)]
    print(f"\n=== 训练 {len(train_days)} 日 / {len(tr):,} 行（purge {TARGET_H} 日）· "
          f"留出 {len(test_days)} 日 / {len(te):,} 行 ===")
    if len(te) < 1000:
        print("留出样本太少，无法判定")
        return 2

    med = tr[feats].median()
    Xt = tr[feats].replace([np.inf, -np.inf], np.nan).fillna(med).values
    Xe = te[feats].replace([np.inf, -np.inf], np.nan).fillna(med).values
    yt, ye = tr["y"].values, te["y"].values

    model = lgb.LGBMRegressor(n_estimators=200, learning_rate=0.03, num_leaves=31,
                              max_depth=5, min_child_samples=50, subsample=0.8,
                              colsample_bytree=0.8, reg_lambda=1.0, random_state=42,
                              n_jobs=-1, verbosity=-1).fit(Xt, yt)
    pred = model.predict(Xe)

    ic, ic_std, nd = daily_ic(pred, ye, te["d"].values)
    pooled = float(spearmanr(pred, ye)[0])

    # 年化 IR 近似：IC × sqrt(每年截面数)
    ir = ic * np.sqrt(242) if np.isfinite(ic) else float("nan")
    t = ic / (ic_std / np.sqrt(nd)) if (np.isfinite(ic) and ic_std > 0 and nd > 0) else float("nan")

    print("\n=== 判定（2026 留出段，purged 日频 IC）===")
    print(f"  IC            {ic:+.4f}  (std {ic_std:.4f} / {nd} 日)")
    print(f"  t 值          {t:+.2f}")
    print(f"  pooled 参考   {pooled:+.4f}")
    print(f"  近似年化 IR   {ir:+.2f}（IC × sqrt(242)，乐观口径）")

    verdict_txt = ("有效（IC ≥ 0.03）" if ic >= 0.03 else
                   "弱/无（0 ≤ IC < 0.03）" if ic >= 0 else "反向（IC < 0）")
    print(f"  → 结论：{verdict_txt}")

    # ---- 组合口径：每日前 5 只，毛/净超额，5 类持有期 A/B ----
    print("\n=== 组合口径（留出段每日取 score 前 5 只，池均值基准）===")
    te2 = te.copy()
    te2["pred"] = pred
    detail = {}
    for h in (5, 10, 20):
        col = f"forward_ret_{h}d"
        sub = te2.dropna(subset=[col])
        if sub.empty:
            continue
        rows = []
        for d, g in sub.groupby("d"):
            if len(g) < 30:
                continue
            srt = g.sort_values("pred", ascending=False)
            ex = srt[col].head(5).mean() - g[col].mean()
            rows.append((d, ex))
        if not rows:
            continue
        r = pd.DataFrame(rows, columns=["d", "ex"])
        gross = float(r["ex"].mean())
        net = gross - 0.00202          # 往返成本，每次换仓一次
        ann = (1 + net) ** (242.0 / h) - 1
        wr = float((r["ex"] > 0).mean())
        seg = {k: round(float(v["ex"].mean()), 5)
               for k, v in r.groupby(r["d"].str[:7])}
        tstat = gross / (r["ex"].std(ddof=1) / np.sqrt(len(r)))
        print(f"  持有 {h:2d} 日 | 毛超额 {gross:+.4f} | 净 {net:+.4f} | "
              f"胜率 {wr:.1%} | 年化 {ann:+.1%} | t={tstat:+.2f} | 样本 {len(r)} 日")
        detail[f"hold_{h}d"] = {
            "gross_mean": round(gross, 5), "net_mean": round(net, 5),
            "win_rate": round(wr, 4), "annualized": round(float(ann), 4),
            "t_stat": round(float(tstat), 2), "days": len(r),
            "by_month": seg,
        }

    # ---- 留出段分段 IC（看稳定性）----
    seg_ic = {}
    for k, g in te2.groupby(te2["d"].str[:7]):
        if len(g) < 30:
            continue
        seg_ic[k] = round(float(spearmanr(g["pred"], g["y"])[0]), 4)
    print(f"\n  留出段分月 pooled IC: {seg_ic}")

    # ---- 可交易口径：流动性前 50% + 剔除科创/北交，5 日与 10 日 ----
    print("\n=== 可交易口径（流动性前 50% · 剔除 688/8/4）===")
    tradable = {}
    try:
        te3 = te2[(te2["liq"] >= 0.5) & (~te2["code"].astype(str).str.match(r"^(688|8|4)"))]
        for h in (5, 10):
            col = f"forward_ret_{h}d"
            sub = te3.dropna(subset=[col])
            rows = []
            for d, g in sub.groupby("d"):
                if len(g) < 30:
                    continue
                srt = g.sort_values("pred", ascending=False)
                rows.append((d, srt[col].head(5).mean() - g[col].mean()))
            r = pd.DataFrame(rows, columns=["d", "ex"])
            gross = float(r["ex"].mean())
            net = gross - 0.00202
            ann = (1 + net) ** (242.0 / h) - 1
            wr = float((r["ex"] > 0).mean())
            tstat = gross / (r["ex"].std(ddof=1) / np.sqrt(len(r)))
            seg = {k: round(float(v["ex"].mean()), 4) for k, v in r.groupby(r["d"].str[:7])}
            print(f"  持有 {h:2d} 日 | 毛 {gross:+.4f} | 净 {net:+.4f} | 胜率 {wr:.1%} | "
                f"年化 {ann:+.1%} | t={tstat:+.2f} | {len(r)} 日")
            print(f"     分月 {seg}")
            tradable[f"hold_{h}d"] = {
                "gross_mean": round(gross, 5), "net_mean": round(net, 5),
                "win_rate": round(wr, 4), "annualized": round(float(ann), 4),
                "t_stat": round(float(tstat), 2), "by_month": seg,
            }
    except Exception as e:      # noqa: BLE001
        print(f"  可交易口径失败: {e}")

    out = {
        "built_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "train_days": len(train_days), "test_days": len(test_days),
        "train_rows": int(len(tr)), "test_rows": int(len(te)),
        "features": feats,
        "single_factor_ic": {c: round(m, 4) for c, m, s, n in single},
        "holdout_ic": round(ic, 6), "holdout_ic_std": round(ic_std, 6),
        "holdout_days": nd, "pooled_ic": round(pooled, 6),
        "t_stat": round(float(t), 3), "approx_annual_ir": round(float(ir), 3),
        "verdict": verdict_txt,
        "portfolio": detail,
        "holdout_monthly_ic": seg_ic,
        "tradable": tradable,
        "note": "技术因子 + 未中性化；不含财务/估值因子，结论不外推到基本面模型",
    }
    (RESEARCH_DIR / "verdict.json").write_text(
        json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n结果已写 {RESEARCH_DIR / 'verdict.json'}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true")
    ap.add_argument("--verdict", action="store_true")
    ap.add_argument("--year", default=None)
    args = ap.parse_args()
    if args.build:
        for y in ([args.year] if args.year else YEARS):
            build_one(y)
        return 0
    if args.verdict:
        return verdict()
    ap.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
