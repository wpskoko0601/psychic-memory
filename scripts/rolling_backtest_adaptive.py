#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""完整滚动回测框架 - 自适应数据范围版
根据可用数据自动计算最大折数
"""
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


def make_model(name: str):
    if name == "lgb":
        import lightgbm as lgb
        with open(MODEL_DIR / "best_params_training_data_fund.json", encoding="utf-8") as f:
            p = json.load(f)["params"].get("lgb_excess10d", {})
        if not p:
            p = {"n_estimators": 400, "learning_rate": 0.025, "num_leaves": 127, "max_depth": 8,
                 "min_child_samples": 15, "subsample": 0.85, "colsample_bytree": 0.7,
                 "reg_alpha": 0.05, "reg_lambda": 0.05, "random_state": 42, "n_jobs": -1,
                 "verbosity": -1, "force_col_wise": True}
        return lgb.LGBMRegressor(**p)
    if name == "xgb":
        import xgboost as xgb
        with open(MODEL_DIR / "best_params_training_data_fund.json", encoding="utf-8") as f:
            p = json.load(f)["params"].get("xgb_excess10d", {})
        if not p:
            p = {"n_estimators": 600, "learning_rate": 0.025, "max_depth": 8,
                 "min_child_weight": 15, "subsample": 0.85, "colsample_bytree": 0.7,
                 "reg_alpha": 0.05, "reg_lambda": 0.05, "random_state": 42, "n_jobs": -1, "verbosity": 0}
        return xgb.XGBRegressor(**p)
    from sklearn.ensemble import RandomForestRegressor
    return RandomForestRegressor(n_estimators=200, max_depth=8, min_samples_leaf=10, random_state=42, n_jobs=-1)


def load_and_prepare(data_name: str, target: str = "excess_ret_10d"):
    df = pd.read_parquet(DATA_DIR / f"{data_name}.parquet")
    df = df.dropna(subset=[target]).copy()
    X = df[SELECTED_FEATURES].astype(float)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)
    return X, y, dates


def make_sample_weights(y: pd.Series, dates: pd.Series) -> np.ndarray:
    uniq_dates = np.array(sorted(set(dates)))
    date_to_weight = {d: 0.3 + 0.7 * i / max(1, len(uniq_dates)-1) 
                      for i, d in enumerate(uniq_dates)}
    time_w = dates.map(date_to_weight).values
    
    vol_w = np.ones_like(y)
    for day in np.unique(dates):
        mask = dates == day
        day_y = y[mask]
        if len(day_y) > 30:
            vol = day_y.std()
            if vol > 0:
                vol_w[mask] = np.clip(vol / y.std(), 0.5, 2.0)
    
    w = time_w * vol_w
    return w / w.mean()


def run_rolling(data_name: str, model_name: str, target: str, 
                train_days: int, test_days: int, step_days: int, top_n: int = 10):
    """运行滚动回测，自动适配数据范围"""
    X, y, dates = load_and_prepare(data_name, target)
    uniq_dates = np.array(sorted(set(dates.values)))
    
    print(f"可用数据: {len(uniq_dates)} 交易日 ({uniq_dates[0]} ~ {uniq_dates[-1]})")
    
    # 自动计算最大折数
    min_required = train_days + test_days
    if len(uniq_dates) < min_required:
        # 数据不足，调整参数
        train_days = max(30, len(uniq_dates) // 3)
        test_days = max(10, len(uniq_dates) // 5)
        step_days = max(5, test_days // 2)
        print(f"数据不足，自动调整: train={train_days}, test={test_days}, step={step_days}")
    
    # 计算折数
    max_folds = (len(uniq_dates) - train_days) // step_days
    if max_folds < 1:
        max_folds = 1
        step_days = len(uniq_dates) - train_days
    
    print(f"滚动配置: train={train_days}, test={test_days}, step={step_days}, 折数={max_folds}")
    
    X_arr, y_arr, date_arr = X.values, y.values, dates.values
    weights = make_sample_weights(y, dates)
    
    daily_rows = []
    fold_details = []
    
    for fold in range(max_folds):
        tr_start = fold * step_days
        tr_end = tr_start + train_days - 1
        te_start = tr_end + 1
        te_end = te_start + test_days - 1
        
        if te_end >= len(uniq_dates):
            # 最后一折可能不足 test_days
            te_end = len(uniq_dates) - 1
            if te_end <= tr_end:
                break
        
        tr_mask = np.isin(dates.values, uniq_dates[tr_start:tr_end+1])
        te_mask = np.isin(dates.values, uniq_dates[te_start:te_end+1])
        
        model = make_model(model_name)
        model.fit(X_arr[tr_mask], y_arr[tr_mask], sample_weight=weights[tr_mask])
        pred = model.predict(X_arr[te_mask])
        
        te_y = y_arr[te_mask]
        te_dates = date_arr[te_mask]
        
        daily_ics = []
        daily_excess = []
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
            daily_ics.append(float(ic) if not np.isnan(ic) else 0.0)
            daily_excess.append(float(excess))
        
        if daily_ics:
            daily_rows.append({
                "fold": fold,
                "date": str(uniq_dates[te_start]),
                "ic": np.mean(daily_ics),
                "excess": np.mean(daily_excess),
                "n_days": len(daily_ics)
            })
        fold_details.append({
            "fold": fold,
            "tr_start": str(uniq_dates[tr_start]),
            "tr_end": str(uniq_dates[tr_end]),
            "te_start": str(uniq_dates[te_start]),
            "te_end": str(uniq_dates[te_end]),
            "tr_samples": int(tr_mask.sum()),
            "te_samples": int(te_mask.sum()),
        })
        print(f"  折 {fold}: {uniq_dates[tr_start]}~{uniq_dates[tr_end]} -> "
              f"{uniq_dates[te_start]}~{uniq_dates[te_end]} "
              f"(IC={np.mean(daily_ics):.4f}, Excess={np.mean(daily_excess):.4%})")
    
    if not daily_rows:
        raise ValueError("无有效折")
    
    daily_df = pd.DataFrame(daily_rows)
    ic_series = daily_df["ic"]
    excess_series = daily_df["excess"]
    
    summary = {
        "model": model_name, "target": target,
        "train_days": train_days, "test_days": test_days, "step_days": step_days,
        "n_folds": len(daily_rows), "n_days": len(daily_df),
        "ic_mean": float(ic_series.mean()), "ic_std": float(ic_series.std()),
        "ic_ir": float(ic_series.mean() / ic_series.std()) if ic_series.std() > 0 else 0,
        "ic_positive_ratio": float((ic_series > 0).mean()),
        "excess_mean": float(excess_series.mean()),
        "excess_std": float(excess_series.std()),
        "daily": daily_df.to_dict(orient="records"),
        "folds": fold_details,
    }
    return summary


def main():
    import argparse
    ap = argparse.ArgumentParser(description="完整滚动回测（自适应）")
    ap.add_argument("--data", required=True)
    ap.add_argument("--model", default="lgb", choices=["lgb", "xgb", "rf"])
    ap.add_argument("--target", default="excess_ret_10d")
    ap.add_argument("--train", type=int, default=60)
    ap.add_argument("--test", type=int, default=20)
    ap.add_argument("--step", type=int, default=20)
    ap.add_argument("--top-n", type=int, default=10)
    args = ap.parse_args()

    summary = run_rolling(args.data, args.model, args.target, 
                          args.train, args.test, args.step, args.top_n)

    out = DATA_DIR / f"rolling_backtest_{args.data}_{args.model}_adaptive.json"
    with open(out, "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    print(f"\n=== 滚动回测汇总 ===")
    print(f"模型: {summary['model']}  目标: {summary['target']}")
    print(f"折数: {summary['n_folds']}  覆盖天数: {summary['n_days']}")
    print(f"IC 均值: {summary['ic_mean']:+.4f}   IC IR: {summary['ic_ir']:+.3f}   IC>0 占比: {summary['ic_positive_ratio']:.1%}")
    print(f"Top{args.top_n} 超额均值: {summary['excess_mean']:+.4%}")
    print(f"报告: {out}")


if __name__ == "__main__":
    main()