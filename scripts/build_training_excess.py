#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""重建 training_data_fund_excess.parquet（原构建链已失传，口径经数据反推核实）

2026-11-23 体检：旧 parquet（29,475 行，2026-07-07~11-10）由已失传的一次性过程
生成，且其 industry_sw1 为板块名污染、14 个 *_neutral 列按板块组计算
（pe_ttm 与 neutral 相关 0.9961，中性化近乎无效）。

口径反推核实（80/80 交易日精确匹配）：
    excess_ret_{h}d = forward_ret_{h}d − 当日全池 forward_ret_{h}d 等权均值

重建步骤：
  1. load_data.prepare_training_data()（含行业 PIT as-of + 真实申万行业中性化）
  2. 计算 excess_ret_{5,10,20}d（口径同上）
  3. 备份旧文件到 data/rescue/ 后写新文件
  4. 打印新旧结构对比，供人工核验

用法：
    python scripts/build_training_excess.py --start 2026-07-01 --end 2026-11-21
"""
from __future__ import annotations

import argparse
import shutil
import sys
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

from load_data import prepare_training_data  # noqa: E402

warnings.filterwarnings("ignore")

DATA_DIR = ROOT / "data" / "processed_data"
RESCUE_DIR = ROOT / "data" / "rescue"
TARGET_FILE = DATA_DIR / "training_data_fund_excess.parquet"
HORIZONS = (5, 10, 20)


def compute_excess(df: pd.DataFrame) -> pd.DataFrame:
    """excess_ret_{h}d = forward_ret_{h}d − 当日全池等权均值（口径经反推核实）"""
    out = df.copy()
    for h in HORIZONS:
        fwd = f"forward_ret_{h}d"
        if fwd not in out.columns:
            continue
        bench = out.groupby("trade_date")[fwd].transform("mean")
        out[f"excess_ret_{h}d"] = out[fwd] - bench
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="重建 training_data_fund_excess.parquet")
    ap.add_argument("--start", default="2026-07-01", help="开始日期（默认覆盖旧文件范围）")
    ap.add_argument("--end", default=None, help="结束日期（默认今天）")
    ap.add_argument("--horizons", default="5,10,20", help="预测周期")
    args = ap.parse_args()

    horizons = [int(h) for h in args.horizons.split(",")]
    global HORIZONS
    HORIZONS = tuple(horizons)

    print("=== 1/4 重建基础训练数据（含行业 PIT + 真实申万行业中性化）===")
    df = prepare_training_data(args.start, args.end, horizons)
    print(f"基础数据: {len(df)} 行, {df['code'].nunique()} 只, "
          f"{df['trade_date'].min()} ~ {df['trade_date'].max()}")

    print("\n=== 2/4 计算 excess 列（口径: forward − 当日全池等权均值）===")
    df = compute_excess(df)
    excess_cols = [c for c in df.columns if c.startswith("excess_ret")]
    for c in excess_cols:
        sub = df[c].dropna()
        print(f"  {c}: n={len(sub)}, mean={sub.mean():.6f}, std={sub.std():.6f}")

    print("\n=== 3/4 备份旧文件并写入 ===")
    if TARGET_FILE.exists():
        RESCUE_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        bak = RESCUE_DIR / f"training_data_fund_excess_old_{stamp}.parquet"
        shutil.copy2(TARGET_FILE, bak)
        old = pd.read_parquet(bak)
        print(f"旧文件已备份: {bak.name}（{len(old)} 行, {old['trade_date'].min()} ~ "
              f"{old['trade_date'].max()}）")
    else:
        old = None
        print("旧文件不存在（首次构建）")

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    df.to_parquet(TARGET_FILE, index=False)
    print(f"新文件已写入: {TARGET_FILE.name}（{len(df)} 行）")

    print("\n=== 4/4 新旧结构对比 ===")
    if old is not None:
        old_cols, new_cols = set(old.columns), set(df.columns)
        only_old = sorted(old_cols - new_cols)
        only_new = sorted(new_cols - old_cols)
        print(f"  旧列数 {len(old_cols)} / 新列数 {len(new_cols)}")
        if only_old:
            print(f"  仅旧文件有（{len(only_old)}）: {only_old[:8]}")
        if only_new:
            print(f"  仅新文件有（{len(only_new)}）: {only_new[:8]}")
        if not only_old and not only_new:
            print("  列集合完全一致")
        # neutral 列的健康度对比（真实行业下中性化应真正生效）
        for c in sorted(new_cols & old_cols):
            if c.endswith("_neutral") and c[:-8] in df.columns and c[:-8] in old.columns:
                try:
                    new_corr = df[[c[:-8], c]].dropna().corr().iloc[0, 1]
                    old_corr = old[[c[:-8], c]].dropna().corr().iloc[0, 1]
                    print(f"  {c}: 原始-中性相关 旧={old_corr:.4f} → 新={new_corr:.4f}")
                except Exception:
                    pass
    print("\n完成")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
