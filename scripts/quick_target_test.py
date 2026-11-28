#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""快速尝试超额收益目标"""
from __future__ import annotations

import json
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.model_selection import TimeSeriesSplit
from sklearn.metrics import r2_score, mean_squared_error
from scipy.stats import spearmanr

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"

warnings.filterwarnings("ignore")

with open(MODEL_DIR / "selected_features_training_data_fund.json", encoding="utf-8") as f:
    SELECTED_FEATURES = json.load(f)["features"]


def try_target(target_col: str, label: str, data_path: Path):
    print(f"\n{'='*50}")
    print(f"尝试目标: {label} ({target_col})")
    print(f"{'='*50}")
    
    df = pd.read_parquet(data_path)
    df = df.dropna(subset=[target_col]).copy()
    X = df[SELECTED_FEATURES].astype(float)
    y = df[target_col].astype(float)
    dates = df["trade_date"].astype(str)
    
    print(f"样本: {len(X)}, 目标均值: {y.mean():.5f}, 标准差: {y.std():.5f}")
    
    # 简单样本权重
    uniq_dates = np.array(sorted(set(dates)))
    date_to_weight = {d: 0.3 + 0.7 * i / max(1, len(uniq_dates)-1) 
                      for i, d in enumerate(uniq_dates)}
    time_w = dates.map(date_to_weight).values
    
    params = {
        "n_estimators": 400, "learning_rate": 0.03, "num_leaves": 127, "max_depth": 8,
        "min_child_samples": 15, "subsample": 0.9, "colsample_bytree": 0.7,
        "reg_alpha": 0.05, "reg_lambda": 0.05, "min_gain_to_split": 0.0,
        "random_state": 42, "n_jobs": -1, "verbosity": -1, "force_col_wise": True
    }
    
    tscv = TimeSeriesSplit(n_splits=5)
    fold_scores = []
    ic_list = []
    
    for fold, (tr_idx, va_idx) in enumerate(tscv.split(X)):
        model = lgb.LGBMRegressor(**params, early_stopping_rounds=50)
        model.fit(
            X.iloc[tr_idx], y.iloc[tr_idx],
            sample_weight=time_w[tr_idx],
            eval_set=[(X.iloc[va_idx], y.iloc[va_idx])],
            eval_sample_weight=[time_w[va_idx]],
            callbacks=[lgb.early_stopping(50), lgb.log_evaluation(0)]
        )
        pred = model.predict(X.iloc[va_idx])
        r2 = r2_score(y.iloc[va_idx], pred)
        fold_scores.append(r2)
        
        # 横截面 IC
        va_dates = dates.iloc[va_idx]
        va_y = y.iloc[va_idx]
        daily_ics = []
        for day in np.unique(va_dates):
            mask = va_dates == day
            if mask.sum() > 30:
                ic, _ = spearmanr(pred[mask], va_y[mask])
                if not np.isnan(ic):
                    daily_ics.append(ic)
        if daily_ics:
            ic_list.append(np.mean(daily_ics))
        print(f"  Fold {fold+1}: R2={r2:.5f}")
    
    avg_r2 = np.mean(fold_scores)
    avg_ic = np.mean(ic_list) if ic_list else 0
    
    print(f"  平均 R2: {avg_r2:.5f}")
    print(f"  平均 IC: {avg_ic:.5f}")
    return avg_r2, avg_ic


if __name__ == "__main__":
    df = pd.read_parquet(DATA_DIR / "training_data_fund_excess.parquet")
    
    print("各目标基础统计:")
    for col in ["excess_ret_5d", "excess_ret_10d", "excess_ret_20d"]:
        d = df.dropna(subset=[col])[col]
        print(f"  {col}: mean={d.mean():.5f}, std={d.std():.5f}, n={len(d)}")
    
    # 尝试超额收益目标
    excess_path = DATA_DIR / "training_data_fund_excess.parquet"
    for col, label in [
        ("excess_ret_5d", "5日超额收益"),
        ("excess_ret_10d", "10日超额收益"),  
        ("excess_ret_20d", "20日超额收益"),
    ]:
        try_target(col, label, excess_path)