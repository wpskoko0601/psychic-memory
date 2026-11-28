#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""训练生产版 10日超额收益 XGB 模型（配合 LGB 组 Ensemble）"""
from __future__ import annotations

import json
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn.model_selection import TimeSeriesSplit
from sklearn.metrics import r2_score, mean_squared_error

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
MODEL_DIR.mkdir(parents=True, exist_ok=True)

warnings.filterwarnings("ignore")

with open(MODEL_DIR / "selected_features_training_data_fund.json", encoding="utf-8") as f:
    SELECTED_FEATURES = json.load(f)["features"]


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


def train_production_10d():
    print("加载数据...")
    df = pd.read_parquet(DATA_DIR / "training_data_fund_excess.parquet")
    target = "excess_ret_10d"
    df = df.dropna(subset=[target]).copy()
    
    X = df[SELECTED_FEATURES].astype(float)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)
    
    print(f"样本: {len(X)}, 目标均值: {y.mean():.5f}, 标准差: {y.std():.5f}")
    
    weights = make_sample_weights(y, df["trade_date"].astype(str))
    print(f"权重范围: {weights.min():.3f} ~ {weights.max():.3f}, 均值: {weights.mean():.3f}")
    
    # 【2026-11-27 1.1.170】同 lgb 脚本：参数优先读 best_params['xgb']，此前写死导致
    #   feature_select_tune 的调参结果从未进入训练（迭代空转的直接原因之一）。
    params = {
        "n_estimators": 300,
        "learning_rate": 0.05,
        "max_depth": 7,
        "min_child_weight": 1,
        "subsample": 0.9,
        "colsample_bytree": 0.7,
        "reg_alpha": 0.5,
        "reg_lambda": 1.0,
        "gamma": 0.0,
        "random_state": 42,
        "n_jobs": -1,
        "verbosity": 0,
    }
    params_source = "hardcoded-default"
    bp_path = MODEL_DIR / "best_params_training_data_fund.json"
    if bp_path.exists():
        try:
            tuned = (json.loads(bp_path.read_text(encoding="utf-8")).get("params") or {}).get("xgb")
            if tuned:
                for k, v in tuned.items():
                    if k in params and k not in ("random_state", "n_jobs", "verbosity"):
                        params[k] = v
                params_source = f"best_params({bp_path.name})"
        except Exception as e:
            print(f"  best_params 读取失败，回退默认参数：{e}")
    print(f"训练参数来源: {params_source}")
    
    print("\n=== CV 验证 (5折) ===")
    tscv = TimeSeriesSplit(n_splits=5)
    fold_r2 = []
    fold_ic = []
    
    for fold, (tr_idx, va_idx) in enumerate(tscv.split(X)):
        model = xgb.XGBRegressor(**params, early_stopping_rounds=50)
        model.fit(
            X.iloc[tr_idx], y.iloc[tr_idx],
            sample_weight=weights[tr_idx],
            eval_set=[(X.iloc[va_idx], y.iloc[va_idx])],
            verbose=False
        )
        pred = model.predict(X.iloc[va_idx])
        r2 = r2_score(y.iloc[va_idx], pred)
        
        from scipy.stats import spearmanr
        va_dates = dates.iloc[va_idx]
        va_y = y.iloc[va_idx]
        daily_ics = []
        for day in np.unique(va_dates):
            mask = va_dates == day
            if mask.sum() > 30:
                ic, _ = spearmanr(pred[mask], va_y[mask])
                if not np.isnan(ic):
                    daily_ics.append(ic)
        avg_ic = np.mean(daily_ics) if daily_ics else 0
        
        fold_r2.append(r2)
        fold_ic.append(avg_ic)
        print(f"  Fold {fold+1}: R2={r2:.5f}, IC={avg_ic:.5f}")
    
    print(f"\nCV 平均: R2={np.mean(fold_r2):.5f}, IC={np.mean(fold_ic):.5f}")
    
    print("\n=== 全量训练 ===")
    final_model = xgb.XGBRegressor(**params)
    final_model.fit(X, y, sample_weight=weights)
    
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    model_name = f"xgb_excess10d_{timestamp}"
    
    import pickle
    model_path = MODEL_DIR / f"{model_name}.pkl"
    with open(model_path, 'wb') as f:
        pickle.dump(final_model, f)
    
    meta = {
        "name": "XGB_Excess_10d",
        "target": "excess_ret_10d",
        "timestamp": datetime.now().isoformat(),
        "params": params,
        "feature_count": len(SELECTED_FEATURES),
        "features": SELECTED_FEATURES,
        "cv_r2": float(np.mean(fold_r2)),
        "cv_ic": float(np.mean(fold_ic)),
        "train_samples": len(X),
    }
    meta_path = MODEL_DIR / f"{model_name}_meta.json"
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    
    # 重要性
    imp = pd.DataFrame({
        'feature': SELECTED_FEATURES,
        'importance': final_model.feature_importances_
    }).sort_values('importance', ascending=False)
    imp_path = MODEL_DIR / f"{model_name}_importance.csv"
    imp.to_csv(imp_path, index=False, encoding='utf-8')
    
    # 更新 best_params
    with open(MODEL_DIR / "best_params_training_data_fund.json", encoding="utf-8") as f:
        bp = json.load(f)
    bp["params"]["xgb_excess10d"] = params
    with open(MODEL_DIR / "best_params_training_data_fund.json", "w", encoding="utf-8") as f:
        json.dump(bp, f, ensure_ascii=False, indent=2)
    
    print(f"\n=== 完成 ===")
    print(f"模型: {model_path}")
    print(f"CV R2: {np.mean(fold_r2):.5f}, CV IC: {np.mean(fold_ic):.5f}")
    print(f"特征数: {len(SELECTED_FEATURES)}")
    
    return final_model, meta


if __name__ == "__main__":
    train_production_10d()