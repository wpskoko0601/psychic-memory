#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""完整滚动回测框架
滚动重训 → 预测 → 评估，逐折输出 IC / 方向准确率 / Top10 超额，最后汇总。

用法：
    python scripts/rolling_backtest.py --data training_data_fund --train 120 --test 20 --step 20 --model lgb
    python scripts/rolling_backtest.py --data training_data_fund --model rf

约定：
    · 数据 = load_data.py 产出的 parquet（含技术/基本面/中性化列）
    · 目标 = forward_ret_5d（5 日前向收益）
    · 特征 = 除元信息/价格/目标外的全部数值列（与 train_model.py 同口径）
    · 每折：用 train 窗口训练，test 窗口逐日预测；预测只允许用 test 日之前的数据
    · 指标：逐日横截面 Spearman IC（对 forward_ret_5d）、Top10 等权 5 日收益 vs 全池均值
    · 结果落 data/processed_data/rolling_backtest_<data>_<model>.json
"""
from __future__ import annotations

import json
import sys
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
DATA_DIR = ROOT / "data" / "processed_data"
warnings.filterwarnings("ignore")

from load_data import prepare_training_data  # noqa: E402

FEATURE_EXCLUDE = [
    "trade_date", "code", "open", "high", "low", "close", "volume", "amount",
    "forward_ret_5d", "forward_ret_10d", "forward_ret_20d",
    "industry_sw1", "total_mv",  # 行业/市值是中性化用辅助列，不进特征
]


def build_matrices(df: pd.DataFrame, target: str):
    df = df.dropna(subset=[target]).copy()
    cols = [c for c in df.columns
            if c not in FEATURE_EXCLUDE
            and pd.api.types.is_numeric_dtype(df[c])]
    df = df.replace([np.inf, -np.inf], np.nan)
    X = df[cols].astype(float)
    med = X.median()
    X = X.fillna(med)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)
    return X, y, dates, cols


def make_model(name: str):
    if name == "lgb":
        import lightgbm as lgb
        return lgb.LGBMRegressor(n_estimators=300, learning_rate=0.03, num_leaves=31,
                                 max_depth=4, min_child_samples=50, subsample=0.8,
                                 colsample_bytree=0.7, random_state=42, n_jobs=-1,
                                 verbosity=-1)
    if name == "xgb":
        import xgboost as xgb
        return xgb.XGBRegressor(n_estimators=300, learning_rate=0.03, max_depth=4,
                                min_child_weight=5, subsample=0.8, colsample_bytree=0.7,
                                random_state=42, n_jobs=-1, verbosity=0)
    from sklearn.ensemble import RandomForestRegressor
    return RandomForestRegressor(n_estimators=200, max_depth=8, min_samples_leaf=10,
                                 random_state=42, n_jobs=-1)


def run(df: pd.DataFrame, model_name: str, train_days: int, test_days: int,
        step_days: int, top_n: int = 10, target: str = "forward_ret_5d") -> dict:
    X, y, dates, cols = build_matrices(df, target)
    uniq_dates = np.array(sorted(set(dates.values)))
    print(f"交易日数: {len(uniq_dates)} ({uniq_dates[0]} ~ {uniq_dates[-1]})")
    print(f"特征数: {len(cols)}, 样本: {len(X)}")

    folds = []
    k = 0
    while True:
        tr_start = k * step_days
        tr_end = tr_start + train_days - 1
        te_start = tr_end + 1
        te_end = te_start + test_days - 1
        if te_end >= len(uniq_dates):
            break
        tr = list(uniq_dates[tr_start:tr_end + 1])
        te = list(uniq_dates[te_start:te_end + 1])
        folds.append((k, tr, te))
        k += 1
    print(f"折叠数: {len(folds)} (train={train_days} test={test_days} step={step_days})")
    if not folds:
        raise ValueError("窗口设置超出数据范围，无法折叠")

    daily_rows = []
    for i, (fold, tr, te) in enumerate(folds):
        tr_mask = np.isin(dates.values, tr)
        te_mask = np.isin(dates.values, te)
        model = make_model(model_name)
        model.fit(X[tr_mask].values, y[tr_mask].values)
        pred = model.predict(X[te_mask].values)
        print(f"折 {i}: {tr[0]} ~ {tr[-1]} → 测 {te[0]} ~ {te[-1]} ({tr_mask.sum()} 训 / {te_mask.sum()} 测)")

        te_y = y[te_mask].values
        te_dates = dates.values[te_mask]
        for day, day_pred, day_y in _grouped_days(pred, te_y, te_dates):
            n = len(day_pred)
            if n < 30:
                continue
            ic, _ = spearmanr(day_pred, day_y)
            order = np.argsort(-day_pred)
            top10 = day_y[order[:top_n]]
            excess = top10.mean() - day_y.mean()
            daily_rows.append({"date": str(day), "n": int(n),
                               "ic": None if np.isnan(ic) else round(float(ic), 5),
                               "top10_5d": round(float(top10.mean()), 6),
                               "pool_5d": round(float(day_y.mean()), 6),
                               "excess": round(float(excess), 6)})

    daily = pd.DataFrame(daily_rows)
    ic_series = daily["ic"].dropna()
    ic_mean = float(ic_series.mean()) if len(ic_series) else None
    ic_ir = float(ic_series.mean() / ic_series.std()) if len(ic_series) > 1 and ic_series.std() > 0 else None
    summary = {
        "model": model_name, "target": target,
        "train_days": train_days, "test_days": test_days, "step_days": step_days,
        "n_folds": len(folds), "n_days": len(daily),
        "ic_mean": ic_mean, "ic_ir": ic_ir,
        "ic_positive_ratio": float((ic_series > 0).mean()) if len(ic_series) else None,
        "excess_mean": float(daily["excess"].mean()) if len(daily) else None,
        "daily": daily.to_dict(orient="records") if len(daily) else [],
    }
    return summary


def _grouped_days(pred, y, dates):
    """按日期逐日产出 (day, 该日 pred 数组, 该日 y 数组)。"""
    out = []
    for day in np.unique(dates):
        mask = dates == day
        out.append((day, pred[mask], y[mask]))
    return out


def main():
    import argparse
    ap = argparse.ArgumentParser(description="完整滚动回测")
    ap.add_argument("--data", required=True, help="parquet 文件名（data/processed_data 下）")
    ap.add_argument("--model", default="lgb", choices=["lgb", "xgb", "rf"])
    ap.add_argument("--train", type=int, default=120, help="训练窗口（交易日）")
    ap.add_argument("--test", type=int, default=20, help="测试窗口（交易日）")
    ap.add_argument("--step", type=int, default=20, help="滚动步长（交易日）")
    ap.add_argument("--top-n", type=int, default=10)
    ap.add_argument("--target", default="forward_ret_5d")
    args = ap.parse_args()

    path = DATA_DIR / f"{args.data}.parquet"
    print(f"加载 {path}")
    df = pd.read_parquet(path)
    summary = run(df, args.model, args.train, args.test, args.step,
                  args.top_n, args.target)

    out = DATA_DIR / f"rolling_backtest_{args.data}_{args.model}.json"
    with open(out, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    print("\n=== 滚动回测汇总 ===")
    print(f"模型: {summary['model']}  折数: {summary['n_folds']}  覆盖天数: {summary['n_days']}")
    if summary["ic_mean"] is not None:
        print(f"IC 均值: {summary['ic_mean']:+.4f}   IC IR: {summary['ic_ir'] or 0:+.3f}"
              f"   IC>0 占比: {summary['ic_positive_ratio']:.1%}")
    if summary["excess_mean"] is not None:
        print(f"Top{args.top_n} 5日超额均值: {summary['excess_mean']:+.4%}")
    print(f"报告: {out}")


if __name__ == "__main__":
    main()
