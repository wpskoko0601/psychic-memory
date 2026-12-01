#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""训练生产版 10日超额收益 LGB 模型（含样本权重、早停、全量重训）"""
from __future__ import annotations

import argparse
import json
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
import lightgbm as lgb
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
    """时间衰减 + 横截面波动率加权"""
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


def train_production_10d(data_path: Path | None = None):
    """训练生产版 10日超额模型"""
    print("加载数据...")
    src = data_path or (DATA_DIR / "training_data_fund_excess.parquet")
    print(f"  数据源: {src}")
    df = pd.read_parquet(src)
    target = "excess_ret_10d"
    df = df.dropna(subset=[target]).copy()
    df = df.sort_values(["trade_date", "code"]).reset_index(drop=True)
    
    X = df[SELECTED_FEATURES].astype(float)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)
    
    print(f"样本: {len(X)}, 目标均值: {y.mean():.5f}, 标准差: {y.std():.5f}")
    
    weights = make_sample_weights(y, df["trade_date"].astype(str))
    print(f"权重范围: {weights.min():.3f} ~ {weights.max():.3f}, 均值: {weights.mean():.3f}")
    
    # 【2026-11-27 1.1.170】参数来源修正：此前这里写死 n_estimators=300/lr=0.01，
    #   feature_select_tune 调出来的 best_params 从未被训练读取 —— 等于「调参白调、
    #   迭代永远用同一组参数」，也是"每周迭代但效果不变"的直接原因之一。
    #   现在优先读 best_params_training_data_fund.json['params']['lgb']，缺失才用默认。
    params = {
        "n_estimators": 300,
        "learning_rate": 0.01,
        "num_leaves": 100,
        "max_depth": 5,
        "min_child_samples": 10,
        "subsample": 0.7,
        "colsample_bytree": 0.8,
        "reg_alpha": 0.1,
        "reg_lambda": 1.0,
        "min_gain_to_split": 0.0,
        "random_state": 42,
        "n_jobs": -1,
        "verbosity": -1,
        "force_col_wise": True,
    }
    params_source = "hardcoded-default"
    bp_path = MODEL_DIR / "best_params_training_data_fund.json"
    if bp_path.exists():
        try:
            tuned = (json.loads(bp_path.read_text(encoding="utf-8")).get("params") or {}).get("lgb")
            if tuned:
                # 只覆盖可调项；random_state/线程/日志类一律保底，避免清单里出现脏值
                for k, v in tuned.items():
                    if k in params and k not in ("random_state", "n_jobs", "verbosity", "force_col_wise"):
                        params[k] = v
                params_source = f"best_params({bp_path.name})"
        except Exception as e:
            print(f"  best_params 读取失败，回退默认参数：{e}")
    print(f"训练参数来源: {params_source}")
    
    # CV 验证：按交易日切分 + 隔离段
    # 【2026-12-01 修正】原实现用 TimeSeriesSplit 切「行号」，同一交易日的数据会同时落在
    # 训练段和验证段（target 是 10 日收益，泄漏更重）——冠军 meta 里 cv_ic=0.154、
    # 样本外只有 0.0018，就是这么来的。现在按「唯一交易日」切，并在验证段前留 PURGE 天。
    print("\n=== CV 验证 (5折 · 按日期切分) ===")
    PURGE = 10
    uniq_dates = np.array(sorted(df["trade_date"].astype(str).unique()))
    fold_r2 = []
    fold_ic = []

    for fold, (tr_idx, va_idx) in enumerate(TimeSeriesSplit(n_splits=5).split(uniq_dates)):
        va_dates = uniq_dates[va_idx]
        tr_dates = uniq_dates[tr_idx]
        purge = set(uniq_dates[max(0, va_idx[0] - PURGE):va_idx[0]])
        tr_dates = np.array([d for d in tr_dates if d not in purge])
        tr_mask = dates.isin(pd.Index(tr_dates)).values
        va_mask = dates.isin(pd.Index(va_dates)).values
        if tr_mask.sum() < 1000 or va_mask.sum() < 200:
            continue

        model = lgb.LGBMRegressor(**params, early_stopping_rounds=50)
        model.fit(
            X[tr_mask], y[tr_mask],
            sample_weight=weights[tr_mask],
            eval_set=[(X[va_mask], y[va_mask])],
            eval_sample_weight=[weights[va_mask]],
            callbacks=[lgb.early_stopping(50), lgb.log_evaluation(0)]
        )
        pred = model.predict(X[va_mask])
        r2 = r2_score(y[va_mask], pred)

        # 横截面 IC
        from scipy.stats import spearmanr
        va_dates_series = dates[va_mask]
        va_y = y[va_mask]
        daily_ics = []
        for day in np.unique(va_dates_series):
            mask = (va_dates_series == day).values
            if mask.sum() > 20:
                ic, _ = spearmanr(pred[mask], va_y[mask])
                if not np.isnan(ic):
                    daily_ics.append(ic)
        avg_ic = np.mean(daily_ics) if daily_ics else 0

        fold_r2.append(r2)
        fold_ic.append(avg_ic)
        print(f"  Fold {fold+1}: {va_dates[0]}~{va_dates[-1]}  "
              f"训练截止 {tr_dates[-1]}  R2={r2:.5f}, IC={avg_ic:.5f}")

    print(f"\nCV 平均: R2={np.mean(fold_r2):.5f}, IC={np.mean(fold_ic):.5f}")
    
    # 全量重训练
    print("\n=== 全量训练 ===")
    final_model = lgb.LGBMRegressor(**params, early_stopping_rounds=None)
    final_model.fit(X, y, sample_weight=weights)
    
    # 保存
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    model_name = f"lgb_excess10d_{timestamp}"
    
    import pickle
    model_path = MODEL_DIR / f"{model_name}.pkl"
    with open(model_path, 'wb') as f:
        pickle.dump(final_model, f)
    
    meta = {
        "name": "LGB_Excess_10d",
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
    bp["params"]["lgb_excess10d"] = params
    with open(MODEL_DIR / "best_params_training_data_fund.json", "w", encoding="utf-8") as f:
        json.dump(bp, f, ensure_ascii=False, indent=2)
    
    print(f"\n=== 完成 ===")
    print(f"模型: {model_path}")
    print(f"CV R2: {np.mean(fold_r2):.5f}, CV IC: {np.mean(fold_ic):.5f}")
    print(f"特征数: {len(SELECTED_FEATURES)}")
    
    return final_model, meta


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


if __name__ == "__main__":
    import pickle

    ap = argparse.ArgumentParser(description="训练 10 日超额 LGB（可选 --data 指定训练集）")
    ap.add_argument("--data", default=None, help="训练集 parquet 路径；默认 training_data_fund_excess.parquet")
    args = ap.parse_args()
    train_production_10d(Path(args.data) if args.data else None)