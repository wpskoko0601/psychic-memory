#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
模型训练脚本
支持随机森林、XGBoost、LightGBM 等模型的训练、调优、评估
"""
from __future__ import annotations

import os
import sys
import json
import pickle
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.model_selection import TimeSeriesSplit, RandomizedSearchCV
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import mean_squared_error, mean_absolute_error, r2_score
from sklearn.preprocessing import StandardScaler
from sklearn.feature_selection import SelectKBest, f_regression

# 可选依赖
try:
    import xgboost as xgb
    HAS_XGB = True
except ImportError:
    HAS_XGB = False
    print("警告: xgboost 未安装，跳过 XGBoost 模型")

try:
    import lightgbm as lgb
    HAS_LGB = True
except ImportError:
    HAS_LGB = False
    print("警告: lightgbm 未安装，跳过 LightGBM 模型")

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
MODEL_DIR.mkdir(parents=True, exist_ok=True)

warnings.filterwarnings('ignore')


def load_data(filepath: Path) -> pd.DataFrame:
    """加载训练数据"""
    print(f"加载数据: {filepath}")
    df = pd.read_parquet(filepath)
    print(f"数据形状: {df.shape}")
    return df


def prepare_features_targets(df: pd.DataFrame, target_horizon: int = 5) -> tuple:
    """准备特征和目标变量"""
    target_col = f'forward_ret_{target_horizon}d'
    
    # 排除非特征列
    exclude_cols = [
        'trade_date', 'code', 'open', 'high', 'low', 'close',
        'volume', 'amount',
        'forward_ret_5d', 'forward_ret_10d', 'forward_ret_20d'
    ]

    # 移除目标列有空值的行
    df_clean = df.dropna(subset=[f'forward_ret_{target_horizon}d']).copy()
    
    # 只保留数值列（中性化后的因子列 + 技术指标 + 行业/市值等字符串列要剔掉）
    feature_cols = [c for c in df_clean.columns
                    if c not in exclude_cols
                    and pd.api.types.is_numeric_dtype(df_clean[c])]
    
    X = df_clean[feature_cols].copy()
    y = df_clean[f'forward_ret_{target_horizon}d'].copy()
    
    # 处理无穷大值
    X = X.replace([np.inf, -np.inf], np.nan)
    
    # 填充缺失值（使用中位数）
    X = X.fillna(X.median())
    
    print(f"特征数量: {len(X.columns)}")
    print(f"样本数量: {len(X)}")
    print(f"目标变量统计: mean={y.mean():.6f}, std={y.std():.6f}")
    
    return X, y, feature_cols


def time_series_split_data(X: pd.DataFrame, y: pd.Series, n_splits: int = 5) -> list:
    """时间序列分割"""
    tscv = TimeSeriesSplit(n_splits=n_splits)
    splits = list(tscv.split(X))
    print(f"时间序列分割: {n_splits} 折")
    for i, (train_idx, val_idx) in enumerate(splits):
        print(f"  Fold {i+1}: 训练 {len(train_idx)}, 验证 {len(val_idx)}")
    return splits


def evaluate_model(y_true: np.ndarray, y_pred: np.ndarray) -> dict:
    """评估模型"""
    mse = mean_squared_error(y_true, y_pred)
    mae = mean_absolute_error(y_true, y_pred)
    r2 = r2_score(y_true, y_pred)
    
    # 方向准确率
    dir_acc = np.mean((y_true > 0) == (y_pred > 0))
    
    return {
        'mse': float(mse),
        'rmse': float(np.sqrt(mse)),
        'mae': float(mae),
        'r2': float(r2),
        'dir_acc': float(dir_acc)
    }


def train_random_forest(X_train, y_train, X_val, y_val, n_iter: int = 50) -> tuple:
    """训练随机森林"""
    print("\n=== 训练随机森林 ===")
    
    param_dist = {
        'n_estimators': [100, 200, 300, 500],
        'max_depth': [5, 10, 15, 20, None],
        'min_samples_split': [2, 5, 10],
        'min_samples_leaf': [1, 2, 4],
        'max_features': ['sqrt', 'log2', 0.3, 0.5],
        'bootstrap': [True, False]
    }
    
    rf = RandomForestRegressor(random_state=42, n_jobs=-1)
    
    search = RandomizedSearchCV(
        rf, param_dist, n_iter=n_iter, cv=3,
        scoring='neg_mean_squared_error',
        n_jobs=-1, random_state=42, verbose=1
    )
    
    search.fit(X_train, y_train)
    
    best_model = search.best_estimator_
    print(f"最佳参数: {search.best_params_}")
    print(f"最佳CV分数: {-search.best_score_:.6f}")
    
    # 验证集评估
    y_pred = best_model.predict(X_train)
    train_metrics = evaluate_model(y_train, y_pred)
    print(f"训练集: {train_metrics}")
    
    y_pred_val = best_model.predict(X_val)
    val_metrics = evaluate_model(y_val, y_pred_val)
    print(f"验证集: {val_metrics}")
    
    # 特征重要性
    importance = pd.DataFrame({
        'feature': X_train.columns,
        'importance': best_model.feature_importances_
    }).sort_values('importance', ascending=False)
    
    return best_model, {'train': train_metrics, 'val': val_metrics}, importance


def train_xgboost(X_train, y_train, X_val, y_val, n_iter: int = 50) -> tuple:
    """训练 XGBoost"""
    if not HAS_XGB:
        return None, None, None
    
    print("\n=== 训练 XGBoost ===")
    
    param_dist = {
        'n_estimators': [100, 200, 300, 500],
        'max_depth': [3, 5, 7, 10],
        'learning_rate': [0.01, 0.05, 0.1, 0.2],
        'subsample': [0.7, 0.8, 0.9, 1.0],
        'colsample_bytree': [0.7, 0.8, 0.9, 1.0],
        'min_child_weight': [1, 3, 5],
        'gamma': [0, 0.1, 0.5],
        'reg_alpha': [0, 0.1, 1],
        'reg_lambda': [1, 1.5, 2]
    }
    
    xgb_model = xgb.XGBRegressor(
        random_state=42, n_jobs=-1, verbosity=0,
        early_stopping_rounds=50
    )
    
    search = RandomizedSearchCV(
        xgb_model, param_dist, n_iter=n_iter, cv=3,
        scoring='neg_mean_squared_error',
        n_jobs=-1, random_state=42, verbose=1
    )
    
    # 使用 eval_set 进行早停
    search.fit(
        X_train, y_train,
        eval_set=[(X_train, y_train), (X_val, y_val)],
        verbose=False
    )
    
    best_model = search.best_estimator_
    print(f"最佳参数: {search.best_params_}")
    print(f"最佳CV分数: {-search.best_score_:.6f}")
    
    # 评估
    y_pred = best_model.predict(X_train)
    train_metrics = evaluate_model(y_train, y_pred)
    print(f"训练集: {train_metrics}")
    
    y_pred_val = best_model.predict(X_val)
    val_metrics = evaluate_model(y_val, y_pred_val)
    print(f"验证集: {val_metrics}")
    
    importance = pd.DataFrame({
        'feature': X_train.columns,
        'importance': best_model.feature_importances_
    }).sort_values('importance', ascending=False)
    
    return best_model, {'train': train_metrics, 'val': val_metrics}, importance


def train_lightgbm(X_train, y_train, X_val, y_val, n_iter: int = 50) -> tuple:
    """训练 LightGBM"""
    if not HAS_LGB:
        return None, None, None
    
    print("\n=== 训练 LightGBM ===")
    
    param_dist = {
        'n_estimators': [100, 200, 300, 500],
        'max_depth': [3, 5, 7, 10, -1],
        'learning_rate': [0.01, 0.05, 0.1, 0.2],
        'num_leaves': [31, 50, 100, 200],
        'subsample': [0.7, 0.8, 0.9, 1.0],
        'colsample_bytree': [0.7, 0.8, 0.9, 1.0],
        'min_child_samples': [10, 20, 50],
        'reg_alpha': [0, 0.1, 1],
        'reg_lambda': [0, 0.1, 1]
    }
    
    lgb_model = lgb.LGBMRegressor(
        random_state=42, n_jobs=-1, verbosity=-1,
        force_col_wise=True
    )
    
    search = RandomizedSearchCV(
        lgb_model, param_dist, n_iter=n_iter, cv=3,
        scoring='neg_mean_squared_error',
        n_jobs=-1, random_state=42, verbose=1
    )
    
    search.fit(
        X_train, y_train,
        eval_set=[(X_train, y_train), (X_val, y_val)],
        eval_metric='rmse',
        callbacks=[lgb.early_stopping(50), lgb.log_evaluation(0)]
    )
    
    best_model = search.best_estimator_
    print(f"最佳参数: {search.best_params_}")
    print(f"最佳CV分数: {-search.best_score_:.6f}")
    
    # 评估
    y_pred = best_model.predict(X_train)
    train_metrics = evaluate_model(y_train, y_pred)
    print(f"训练集: {train_metrics}")
    
    y_pred_val = best_model.predict(X_val)
    val_metrics = evaluate_model(y_val, y_pred_val)
    print(f"验证集: {val_metrics}")
    
    importance = pd.DataFrame({
        'feature': X_train.columns,
        'importance': best_model.feature_importances_
    }).sort_values('importance', ascending=False)
    
    return best_model, {'train': train_metrics, 'val': val_metrics}, importance


def train_ensemble(models: dict, X_train, y_train, X_val, y_val) -> dict:
    """训练集成模型"""
    print("\n=== 训练集成模型 ===")
    
    # 简单平均集成
    predictions = {}
    for name, model in models.items():
        if model is not None:
            pred = model.predict(X_val)
            predictions[name] = pred
    
    if len(predictions) >= 2:
        # 简单平均
        ensemble_pred = np.mean(list(predictions.values()), axis=0)
        ensemble_metrics = evaluate_model(y_val, ensemble_pred)
        print(f"简单平均集成: {ensemble_metrics}")
        
        # 加权平均（按验证集 R2 权重）
        weights = {}
        for name, model in models.items():
            if model is not None:
                pred = model.predict(X_val)
                r2 = r2_score(y_val, pred)
                weights[name] = max(r2, 0)  # 负权重设为0
        
        total_weight = sum(weights.values())
        if total_weight > 0:
            weighted_pred = sum(
                weights[name] * pred for name, pred in predictions.items()
            ) / total_weight
            weighted_metrics = evaluate_model(y_val, weighted_pred)
            print(f"加权平均集成: {weighted_metrics}")
            return {'simple': ensemble_metrics, 'weighted': weighted_metrics}
    
    return {}


def save_model(model, name: str, metrics: dict, importance: pd.DataFrame = None):
    """保存模型"""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    model_name = f"{name}_{timestamp}"
    
    # 保存模型
    model_path = MODEL_DIR / f"{model_name}.pkl"
    with open(model_path, 'wb') as f:
        pickle.dump(model, f)
    
    # 保存元数据
    meta = {
        'name': name,
        'timestamp': timestamp,
        'metrics': metrics,
        'feature_count': len(model.feature_importances_) if hasattr(model, 'feature_importances_') else 0
    }
    meta_path = MODEL_DIR / f"{model_name}_meta.json"
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    
    # 保存特征重要性
    if importance is not None:
        imp_path = MODEL_DIR / f"{model_name}_importance.csv"
        importance.to_csv(imp_path, index=False, encoding='utf-8')
    
    print(f"模型已保存: {model_path}")
    return model_path


def main():
    import argparse
    
    parser = argparse.ArgumentParser(description="训练选股模型")
    parser.add_argument("--data", default="training_data", help="训练数据文件名")
    parser.add_argument("--horizon", type=int, default=5, help="预测周期")
    parser.add_argument("--n_iter", type=int, default=30, help="随机搜索迭代次数")
    parser.add_argument("--models", default="rf,xgb,lgb", help="训练的模型,逗号分隔")
    
    args = parser.parse_args()
    
    # 加载数据
    data_path = DATA_DIR / f"{args.data}.parquet"
    df = load_data(DATA_DIR / f"{args.data}.parquet")
    
    # 准备特征和目标
    X, y, feature_cols = prepare_features_targets(df, args.horizon)
    
    # 时间序列分割
    splits = time_series_split_data(X, y, n_splits=5)
    
    # 使用最后一折作为最终验证
    train_idx, val_idx = splits[-1]
    X_train, X_val = X.iloc[train_idx], X.iloc[val_idx]
    y_train, y_val = y.iloc[train_idx], y.iloc[val_idx]
    
    print(f"\n最终训练集: {len(X_train)}, 验证集: {len(X_val)}")
    
    # 标准化（可选，树模型不需要）
    # scaler = StandardScaler()
    # X_train = pd.DataFrame(scaler.fit_transform(X_train), columns=X_train.columns, index=X_train.index)
    # X_val = pd.DataFrame(scaler.transform(X_val), columns=X_val.columns, index=X_val.index)
    
    models = {}
    all_metrics = {}
    all_importance = {}
    
    # 训练模型
    model_list = args.models.split(',')
    
    if 'rf' in model_list:
        model, metrics, importance = train_random_forest(X_train, y_train, X_val, y_val, args.n_iter)
        if model:
            models['rf'] = model
            all_metrics['rf'] = metrics
            all_importance['rf'] = importance
            save_model(model, 'rf', metrics, importance)
    
    if 'xgb' in model_list and HAS_XGB:
        model, metrics, importance = train_xgboost(X_train, y_train, X_val, y_val, args.n_iter)
        if model:
            models['xgb'] = model
            all_metrics['xgb'] = metrics
            all_importance['xgb'] = importance
            save_model(model, 'xgb', metrics, importance)
    
    if 'lgb' in model_list and HAS_LGB:
        model, metrics, importance = train_lightgbm(X_train, y_train, X_val, y_val, args.n_iter)
        if model:
            models['lgb'] = model
            all_metrics['lgb'] = metrics
            all_importance['lgb'] = importance
            save_model(model, 'lgb', metrics, importance)
    
    # 集成
    ensemble_metrics = train_ensemble(models, X_train, y_train, X_val, y_val)
    all_metrics['ensemble'] = ensemble_metrics
    
    # 保存汇总报告
    report = {
        'timestamp': datetime.now().isoformat(),
        'horizon': args.horizon,
        'data_shape': f"{len(X)}x{len(X.columns)}",
        'train_size': len(X_train),
        'val_size': len(X_val),
        'models': list(models.keys()),
        'metrics': all_metrics,
        'feature_count': len(X.columns)
    }
    
    report_path = MODEL_DIR / f"training_report_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json"
    with open(report_path, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    
    print(f"\n=== 训练完成 ===")
    print(f"报告已保存: {report_path}")
    print(f"模型目录: {MODEL_DIR}")
    
    # 打印最佳模型
    best_model = None
    best_r2 = -1
    for name, metrics in all_metrics.items():
        if name != 'ensemble' and isinstance(metrics, dict) and 'val' in metrics:
            r2 = metrics['val'].get('r2', -1)
            if r2 > best_r2:
                best_r2 = r2
                best_model = name
    
    if best_model:
        print(f"\n最佳模型: {best_model} (验证集 R2 = {best_r2:.4f})")
    
    return models, all_metrics


if __name__ == "__main__":
    main()