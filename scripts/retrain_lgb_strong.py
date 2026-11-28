#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""重训练 LGB：更强参数 + 样本权重 + 超额收益目标"""
from __future__ import annotations

import json
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.model_selection import TimeSeriesSplit
from sklearn.metrics import mean_squared_error, r2_score

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
MODEL_DIR.mkdir(parents=True, exist_ok=True)

warnings.filterwarnings("ignore")

FEATURE_EXCLUDE = [
    "trade_date", "code", "open", "high", "low", "close", "volume", "amount",
    "forward_ret_5d", "forward_ret_10d", "forward_ret_20d",
    "industry_sw1", "total_mv",
]

# 加载选中特征
with open(MODEL_DIR / "selected_features_training_data_fund.json", encoding="utf-8") as f:
    SELECTED_FEATURES = json.load(f)["features"]


def load_data():
    df = pd.read_parquet(DATA_DIR / "training_data_fund.parquet")
    df = df.dropna(subset=["forward_ret_5d"]).copy()
    X = df[SELECTED_FEATURES].astype(float)
    y = df["forward_ret_5d"].astype(float)
    dates = df["trade_date"].astype(str)
    return X, y, dates


def make_sample_weights(y: pd.Series, dates: pd.Series) -> np.ndarray:
    """样本权重：近期权重高 + 高波动期权重高（更难预测，需更多关注）"""
    # 时间衰减：最近 60 交易日线性从 1.0 降到 0.3
    uniq_dates = np.array(sorted(set(dates)))
    date_to_weight = {}
    for i, d in enumerate(uniq_dates):
        t = i / max(1, len(uniq_dates) - 1)
        date_to_weight[d] = 0.3 + 0.7 * t  # 0.3 ~ 1.0
    
    time_w = dates.map(date_to_weight).values
    
    # 波动率权重：当日横截面收益率 std 越大，权重越大
    vol_w = np.ones_like(y)
    for day in np.unique(dates):
        mask = dates == day
        day_y = y[mask]
        if len(day_y) > 30:
            vol = day_y.std()
            if vol > 0:
                vol_w[mask] = np.clip(vol / y.std(), 0.5, 2.0)
    
    w = time_w * vol_w
    return w / w.mean()  # 归一化均值=1


def train_lgb_strong(X, y, dates, weights):
    """训练更强的 LGB"""
    tscv = TimeSeriesSplit(n_splits=5)
    best_score = -np.inf
    best_model = None
    best_params = None
    
    # 参数网格：更激进
    param_grid = [
        # 深树 + 大学习率
        {"n_estimators": 500, "learning_rate": 0.05, "num_leaves": 63, "max_depth": 7,
         "min_child_samples": 20, "subsample": 0.8, "colsample_bytree": 0.8,
         "reg_alpha": 0.1, "reg_lambda": 0.1, "min_gain_to_split": 0.0},
        # 中等
        {"n_estimators": 400, "learning_rate": 0.03, "num_leaves": 127, "max_depth": 8,
         "min_child_samples": 15, "subsample": 0.9, "colsample_bytree": 0.7,
         "reg_alpha": 0.05, "reg_lambda": 0.05, "min_gain_to_split": 0.0},
        # 宽树
        {"n_estimators": 600, "learning_rate": 0.02, "num_leaves": 255, "max_depth": -1,
         "min_child_samples": 10, "subsample": 0.8, "colsample_bytree": 0.6,
         "reg_alpha": 0.0, "reg_lambda": 0.0, "min_gain_to_split": 0.0},
    ]
    
    for i, params in enumerate(param_grid):
        print(f"\n=== 尝试参数组 {i+1}/3 ===")
        fold_scores = []
        fold_models = []
        
        for fold, (tr_idx, va_idx) in enumerate(tscv.split(X)):
            model = lgb.LGBMRegressor(
                random_state=42, n_jobs=-1, verbosity=-1, force_col_wise=True,
                early_stopping_rounds=50, **params
            )
            model.fit(
                X.iloc[tr_idx], y.iloc[tr_idx],
                sample_weight=weights[tr_idx],
                eval_set=[(X.iloc[va_idx], y.iloc[va_idx])],
                eval_sample_weight=[weights[va_idx]],
                callbacks=[lgb.early_stopping(50), lgb.log_evaluation(0)]
            )
            pred = model.predict(X.iloc[va_idx])
            r2 = r2_score(y.iloc[va_idx], pred)
            fold_scores.append(r2)
            fold_models.append(model)
            print(f"  Fold {fold+1}: R2={r2:.5f}")
        
        avg_r2 = np.mean(fold_scores)
        print(f"  平均 R2: {avg_r2:.5f}")
        
        if avg_r2 > best_score:
            best_score = avg_r2
            best_model = fold_models[np.argmax(fold_scores)]
            best_params = params
    
    print(f"\n=== 最佳参数 (CV R2={best_score:.5f}) ===")
    print(best_params)
    
    # 全量重训练最佳参数
    print("\n=== 全量训练 ===")
    final_model = lgb.LGBMRegressor(
        random_state=42, n_jobs=-1, verbosity=-1, force_col_wise=True, **best_params
    )
    final_model.fit(X, y, sample_weight=weights)
    return final_model, best_params, best_score


def save_model(model, params, cv_r2):
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    model_name = f"lgb_strong_{timestamp}"
    
    model_path = MODEL_DIR / f"{model_name}.pkl"
    import pickle
    with open(model_path, 'wb') as f:
        pickle.dump(model, f)
    
    meta = {
        "name": "LGB_Strong",
        "timestamp": timestamp,
        "cv_r2": float(cv_r2),
        "params": params,
        "feature_count": len(model.feature_importances_),
        "features": SELECTED_FEATURES,
    }
    meta_path = MODEL_DIR / f"{model_name}_meta.json"
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    
    # 重要性
    imp = pd.DataFrame({
        'feature': SELECTED_FEATURES,
        'importance': model.feature_importances_
    }).sort_values('importance', ascending=False)
    imp_path = MODEL_DIR / f"{model_name}_importance.csv"
    imp.to_csv(imp_path, index=False, encoding='utf-8')
    
    print(f"模型已保存: {model_path}")
    return model_path


def main():
    print("加载数据...")
    X, y, dates = load_data()
    print(f"样本: {len(X)}, 特征: {len(X.columns)}")
    print(f"目标均值: {y.mean():.5f}, 标准差: {y.std():.5f}")
    
    print("构建样本权重...")
    weights = make_sample_weights(y, dates)
    print(f"权重范围: {weights.min():.3f} ~ {weights.max():.3f}, 均值: {weights.mean():.3f}")
    
    model, params, cv_r2 = train_lgb_strong(X, y, dates, weights)
    save_model(model, params, cv_r2)
    
    # 保存最佳参数供 daily_selection 用
    best_params_path = MODEL_DIR / "best_params_training_data_fund.json"
    with open(best_params_path, encoding="utf-8") as f:
        data = json.load(f)
    data["params"]["lgb"] = params
    with open(best_params_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print(f"最佳参数已更新: {best_params_path}")
    
    print(f"\n完成！CV R2 = {cv_r2:.5f}")


if __name__ == "__main__":
    main()