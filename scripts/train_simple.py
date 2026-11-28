#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
简化版模型训练脚本 - 快速验证流程
"""
from __future__ import annotations

import json
import pickle
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.model_selection import TimeSeriesSplit
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import mean_squared_error, mean_absolute_error, r2_score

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
    
    feature_cols = [c for c in df.columns if c not in [
        'trade_date', 'code', 'open', 'high', 'low', 'close',
        'volume', 'amount',
        'forward_ret_5d', 'forward_ret_10d', 'forward_ret_20d'
    ]]
    
    df_clean = df.dropna(subset=[f'forward_ret_5d']).copy()
    
    X = df_clean[feature_cols].copy()
    y = df_clean['forward_ret_5d'].copy()
    
    # 处理无穷大值
    X = X.replace([np.inf, -np.inf], np.nan)
    X = X.fillna(X.median())
    
    print(f"特征数量: {len(X.columns)}")
    print(f"样本数量: {len(X)}")
    print(f"目标变量统计: mean={y.mean():.6f}, std={y.std():.6f}")
    
    return X, y, feature_cols


def evaluate_model(y_true: np.ndarray, y_pred: np.ndarray) -> dict:
    """评估模型"""
    mse = mean_squared_error(y_true, y_pred)
    mae = mean_absolute_error(y_true, y_pred)
    r2 = r2_score(y_true, y_pred)
    dir_acc = np.mean((y_true > 0) == (y_pred > 0))
    
    return {
        'mse': float(mse),
        'rmse': float(np.sqrt(mse)),
        'mae': float(mae),
        'r2': float(r2),
        'dir_acc': float(dir_acc)
    }


def train_random_forest(X_train, y_train, X_val, y_val, n_estimators=200, max_depth=10) -> tuple:
    """训练随机森林"""
    print("\n=== 训练随机森林 ===")
    
    rf = RandomForestRegressor(
        n_estimators=n_estimators,
        max_depth=max_depth,
        min_samples_split=5,
        min_samples_leaf=2,
        max_features='sqrt',
        random_state=42,
        n_jobs=-1
    )
    
    rf.fit(X_train, y_train)
    
    # 评估
    y_pred = rf.predict(X_train)
    train_metrics = evaluate_model(y_train, y_pred)
    print(f"训练集: {train_metrics}")
    
    y_pred_val = rf.predict(X_val)
    val_metrics = evaluate_model(y_val, y_pred_val)
    print(f"验证集: {val_metrics}")
    
    # 特征重要性
    importance = pd.DataFrame({
        'feature': X_train.columns,
        'importance': rf.feature_importances_
    }).sort_values('importance', ascending=False)
    
    return rf, {'train': train_metrics, 'val': val_metrics}, importance


def save_model(model, name: str, metrics: dict, importance: pd.DataFrame = None):
    """保存模型"""
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    model_name = f"rf_{timestamp}"
    
    model_path = MODEL_DIR / f"{model_name}.pkl"
    with open(model_path, 'wb') as f:
        pickle.dump(model, f)
    
    meta = {
        'name': 'RandomForest',
        'timestamp': datetime.now().isoformat(),
        'metrics': metrics,
        'feature_count': len(model.feature_importances_)
    }
    meta_path = MODEL_DIR / f"rf_{timestamp}_meta.json"
    with open(meta_path, 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    
    if importance is not None:
        imp_path = MODEL_DIR / f"rf_{timestamp}_importance.csv"
        importance.to_csv(imp_path, index=False, encoding='utf-8')
    
    print(f"模型已保存: {model_path}")
    return model_path


def main():
    import argparse
    
    parser = argparse.ArgumentParser(description="训练随机森林模型")
    parser.add_argument("--data", default="training_data", help="训练数据文件名")
    parser.add_argument("--horizon", type=int, default=5, help="预测周期")
    
    args = parser.parse_args()
    
    # 加载数据
    data_path = Path("data/processed_data") / f"{args.data}.parquet"
    df = pd.read_parquet(data_path)
    print(f"数据形状: {df.shape}")
    
    # 准备特征和目标
    target_col = 'forward_ret_5d'
    feature_cols = [c for c in df.columns if c not in [
        'trade_date', 'code', 'open', 'high', 'low', 'close',
        'volume', 'amount', 'forward_ret_5d', 'forward_ret_10d', 'forward_ret_20d'
    ]]
    
    df_clean = df.dropna(subset=['forward_ret_5d']).copy()
    X = df_clean[feature_cols].copy()
    y = df_clean['forward_ret_5d'].copy()
    
    X = X.replace([np.inf, -np.inf], np.nan).fillna(X.median())
    
    print(f"特征数量: {len(X.columns)}")
    print(f"样本数量: {len(X)}")
    print(f"目标变量统计: mean={y.mean():.6f}, std={y.std():.6f}")
    
    # 时间序列分割 - 使用最后 20% 作为验证集
    split_idx = int(len(X) * 0.8)
    X_train, X_val = X.iloc[:split_idx], X.iloc[split_idx:]
    y_train, y_val = y.iloc[:split_idx], y.iloc[split_idx:]
    
    print(f"训练集: {len(X_train)}, 验证集: {len(X_val)}")
    
    # 训练随机森林
    model, metrics, importance = train_random_forest(X_train, y_train, X_val, y_val)
    
    # 保存模型
    save_model(model, 'rf', metrics, importance)
    
    # 保存报告
    report = {
        'timestamp': datetime.now().isoformat(),
        'horizon': 5,
        'data_shape': f"{len(X)}x{len(X.columns)}",
        'train_size': len(X_train),
        'val_size': len(X_val),
        'metrics': metrics,
        'feature_count': len(feature_cols)
    }
    
    report_path = Path("src/models") / f"training_report_{datetime.now().strftime('%Y%m%d_%H%M%S')}.json"
    with open(report_path, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    
    print(f"\n=== 训练完成 ===")
    print(f"验证集 R2: {metrics['val']['r2']:.4f}")
    print(f"验证集方向准确率: {metrics['val']['dir_acc']:.4f}")
    print(f"报告已保存: {report_path}")


if __name__ == "__main__":
    import argparse
    import pickle
    
    parser = argparse.ArgumentParser(description="训练随机森林模型")
    parser.add_argument("--data", default="training_data", help="训练数据文件名")
    parser.add_argument("--horizon", type=int, default=5, help="预测周期")
    
    args = parser.parse_args()
    main()