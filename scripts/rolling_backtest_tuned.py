#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用选中特征 + 最佳参数跑滚动回测验证"""
from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
warnings.filterwarnings("ignore")

with open(MODEL_DIR / "selected_features_training_data_fund.json", encoding="utf-8") as f:
    SELECTED_FEATURES = json.load(f)["features"]

with open(MODEL_DIR / "best_params_training_data_fund.json", encoding="utf-8") as f:
    BEST_PARAMS = json.load(f)["params"]


def make_model(name: str):
    if name == "lgb":
        import lightgbm as lgb
        p = BEST_PARAMS.get("lgb", {})
        return lgb.LGBMRegressor(random_state=42, n_jobs=-1, verbosity=-1, force_col_wise=True, **p)
    if name == "xgb":
        import xgboost as xgb
        p = BEST_PARAMS.get("xgb", {})
        return xgb.XGBRegressor(random_state=42, n_jobs=-1, verbosity=0, **p)
    from sklearn.ensemble import RandomForestRegressor
    return RandomForestRegressor(n_estimators=200, max_depth=8, min_samples_leaf=10, random_state=42, n_jobs=-1)


def run(df: pd.DataFrame, model_name: str, train_days: int, test_days: int, step_days: int, top_n: int = 10, target: str = "forward_ret_5d") -> dict:
    FEATURE_EXCLUDE = [
        "trade_date", "code", "open", "high", "low", "close", "volume", "amount",
        "forward_ret_5d", "forward_ret_10d", "forward_ret_20d",
        "industry_sw1", "total_mv",
    ]
    df = df.dropna(subset=[target]).copy()
    X = df[SELECTED_FEATURES].astype(float)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)

    uniq_dates = np.array(sorted(set(dates.values)))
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
        for day in np.unique(te_dates):
            mask = te_dates == day
            day_pred = pred[mask]
            day_y = te_y[mask]
            n = len(day_pred)
            if n < 30:
                continue
            ic, _ = spearmanr(day_pred, day_y)
            order = np.argsort(-day_pred)
            top = day_y[order[:top_n]]
            excess = top.mean() - day_y.mean()
            daily_rows.append({"date": str(day), "n": int(n),
                               "ic": None if np.isnan(ic) else round(float(ic), 5),
                               "top10_5d": round(float(top.mean()), 6),
                               "pool_5d": round(float(day_y.mean()), 6),
                               "excess": round(float(excess), 6)})

    daily = pd.DataFrame(daily_rows)
    ic_series = daily["ic"].dropna()
    ic_mean = float(ic_series.mean()) if len(ic_series) else None
    ic_ir = float(ic_series.mean() / ic_series.std()) if len(ic_series) > 1 and ic_series.std() > 0 else None
    summary = {
        "model": model_name, "target": target,
        "train_days": train_days, "test_days": test_days, "step_days": step_days,
        "n_folds": len(folds), "n_days": len(daily), "n_features": len(SELECTED_FEATURES),
        "ic_mean": ic_mean, "ic_ir": ic_ir,
        "ic_positive_ratio": float((ic_series > 0).mean()) if len(ic_series) else None,
        "excess_mean": float(daily["excess"].mean()) if len(daily) else None,
        "daily": daily.to_dict(orient="records") if len(daily) else [],
    }
    return summary


def main():
    import argparse
    ap = argparse.ArgumentParser(description="用选中特征+最佳参数跑滚动回测")
    ap.add_argument("--data", required=True)
    ap.add_argument("--model", default="lgb", choices=["lgb", "xgb", "rf"])
    ap.add_argument("--train", type=int, default=60)
    ap.add_argument("--test", type=int, default=20)
    ap.add_argument("--step", type=int, default=20)
    ap.add_argument("--top-n", type=int, default=10)
    ap.add_argument("--target", default="forward_ret_5d")
    args = ap.parse_args()

    path = DATA_DIR / f"{args.data}.parquet"
    print(f"加载 {path}")
    df = pd.read_parquet(path)
    summary = run(df, args.model, args.train, args.test, args.step, args.top_n, args.target)

    out = DATA_DIR / f"rolling_backtest_{args.data}_{args.model}_tuned.json"
    with open(out, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    print("\n=== 滚动回测汇总 ===")
    print(f"模型: {summary['model']}  特征数: {summary['n_features']}  折数: {summary['n_folds']}  覆盖天数: {summary['n_days']}")
    if summary["ic_mean"] is not None:
        print(f"IC 均值: {summary['ic_mean']:+.4f}   IC IR: {summary['ic_ir'] or 0:+.3f}   IC>0 占比: {summary['ic_positive_ratio']:.1%}")
    if summary["excess_mean"] is not None:
        print(f"Top{args.top_n} 5日超额均值: {summary['excess_mean']:+.4%}")
    print(f"报告: {out}")


if __name__ == "__main__":
    main()