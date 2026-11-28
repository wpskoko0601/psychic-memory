#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""特征选择 + 超参调优一体化脚本（折内筛选版）

2026-11-23 体检修复（防泄漏三处）：
1. 标签列动态排除：旧实现只硬编码 forward_ret_5d/10d/20d，用
   --target excess_ret_10d 时目标列会混进特征（生产模型正是该目标！）。
   现在排除 target 本身 + 所有 forward_ret*/excess_ret* 模式列。
2. 特征选择移入 CV 训练折内：旧实现先在全量上做 IC/MI/RF 筛选再 CV，
   验证折的标签信息经筛选泄漏给训练折。现在每折只在自己的训练段上筛选。
3. 缺失值中位数只在训练段上拟合，不再用全量（含未来）中位数填充。

新增：自动留出最后 20% 交易日作为最终评估段，产出诚实的样本外 RMSE。

产出（与旧版同名，daily_selection.py 可直接用）：
  src/models/selected_features_{data}.json   最终特征列表（在整个训练段上选出）
  src/models/best_params_{data}.json         最佳参数 + 折内 CV 指标 + 留出段指标

用法：
    python scripts/feature_select_tune.py --data training_data_fund --top-k 30 --n-iter 30
"""
from __future__ import annotations

import json
import warnings
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.ensemble import RandomForestRegressor
from sklearn.feature_selection import mutual_info_regression
from sklearn.model_selection import TimeSeriesSplit

try:
    import xgboost as xgb
    HAS_XGB = True
except ImportError:
    HAS_XGB = False

try:
    import lightgbm as lgb
    HAS_LGB = True
except ImportError:
    HAS_LGB = False

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
MODEL_DIR.mkdir(parents=True, exist_ok=True)

warnings.filterwarnings("ignore")

# 基础排除列（非特征列）
BASE_EXCLUDE = [
    "trade_date", "code", "name", "open", "high", "low", "close", "volume", "amount",
    "industry_sw1", "total_mv", "feature_count",
    # 【2026-11-27 1.1.170】复权中间量：adj_close 是价格水平、factor 是复权因子，
    # 二者都和 ma_5 同类（跨股票不可比），只能用于算标签/指标，绝不是特征。
    "adj_close", "factor",
]
# 标签列模式前缀：任何以这些前缀开头的数值列都是未来信息，一律排除
LABEL_PREFIXES = ("forward_ret", "excess_ret")

# 特征覆盖率下限：非空样本占比低于此值的列不得进入筛选（数值列浮点）
MIN_COVERAGE = 0.5


def _label_columns(df: pd.DataFrame, target: str) -> set:
    """target 本身 + 所有标签模式列（动态发现，不依赖硬编码清单）"""
    labels = {target}
    labels |= {c for c in df.columns if c.startswith(LABEL_PREFIXES)}
    return labels


def load_and_prepare(data_name: str, target: str = "forward_ret_5d"):
    df = pd.read_parquet(DATA_DIR / f"{data_name}.parquet")
    df = df.dropna(subset=[target]).copy()

    # 【2026-11-27 1.1.170】两道清洁闸（防止旧 parquet 里的存量问题复现）：
    #   ① 绝对量级列（价格/成交量原值、MACD 价差）是横截面伪因子，一律剔除；
    #   ② 覆盖率 < 50% 的稀疏列剔除（实测 amount_ratio_5_20 只有 3 日有值却进了清单）。
    from feature_pipeline import drop_absolute_scale_cols
    df, dropped_abs = drop_absolute_scale_cols(df)
    if dropped_abs:
        print(f"[load] 剔除绝对量级列 {len(dropped_abs)} 个: {dropped_abs}")

    exclude = set(BASE_EXCLUDE) | _label_columns(df, target)
    cols = [c for c in df.columns
            if c not in exclude
            and pd.api.types.is_numeric_dtype(df[c])]
    if not cols:
        raise ValueError(f"排除标签列后没有可用特征列，请检查数据文件 {data_name}")
    df = df.replace([np.inf, -np.inf], np.nan)
    X = df[cols].astype(float)
    # 丢弃整列全空的列：全 NaN 列的 median 也是 NaN，后续 fillna 无效
    # （如实测：daily_fundamental 的 eps_growth/payout_ratio/forecast 类字段新浪源全空）
    all_nan = [c for c in X.columns if X[c].notna().sum() == 0]
    if all_nan:
        print(f"[load] 丢弃全空特征列 {len(all_nan)} 个: {all_nan}")
        X = X.drop(columns=all_nan)
    sparse = [c for c in X.columns if X[c].notna().mean() < MIN_COVERAGE]
    if sparse:
        print(f"[load] 丢弃低覆盖特征列（非空 < {MIN_COVERAGE:.0%}）{len(sparse)} 个: {sparse}")
        X = X.drop(columns=sparse)
    cols = list(X.columns)
    y = df[target].astype(float)
    dates = df["trade_date"].astype(str)
    return X, y, dates, cols


def _fill_median(X_train: pd.DataFrame, X_apply: pd.DataFrame) -> pd.DataFrame:
    """用训练段中位数填充（不得用全量中位数——含未来数据）"""
    med = X_train.median()
    return X_apply.fillna(med)


def single_factor_ic(X: pd.DataFrame, y: pd.Series, dates: pd.Series) -> pd.Series:
    """逐因子算横截面 Spearman IC 均值（只看有 30+ 样本的日子）"""
    ics = []
    for col in X.columns:
        daily_ics = []
        for day in np.unique(dates):
            mask = dates == day
            if mask.sum() < 30:
                continue
            ic, _ = spearmanr(X.loc[mask, col], y[mask])
            if not np.isnan(ic):
                daily_ics.append(ic)
        ics.append((col, np.mean(daily_ics) if daily_ics else 0.0))
    return pd.Series(dict(ics), name="ic_mean")


def select_features(X, y, dates, feature_names, top_k=30):
    """三重过滤：IC | 互信息 | RF 重要性 → 取交集 Top-K

    注意：本函数只应喂给「训练段」数据；调用方保证 X/y/dates 不含评估折。
    """
    print("  1/3 单因子 IC...")
    ic_s = single_factor_ic(X, y, dates).sort_values(ascending=False)

    print("  2/3 互信息...")
    mi = pd.Series(
        mutual_info_regression(X.values, y.values, random_state=42),
        index=feature_names
    ).sort_values(ascending=False)

    print("  3/3 RF 重要性...")
    rf = RandomForestRegressor(n_estimators=100, max_depth=6, random_state=42, n_jobs=-1)
    rf.fit(X.values, y.values)
    rf_imp = pd.Series(rf.feature_importances_, index=feature_names).sort_values(ascending=False)

    # 各取前 2*K 做交集，保证候选池够大
    pool = 2 * top_k
    candidates = set(ic_s.head(pool).index) & set(mi.head(pool).index) & set(rf_imp.head(pool).index)
    # 若交集不足 top_k，按 IC 补齐
    selected = list(candidates)
    if len(selected) < top_k:
        for c in ic_s.index:
            if c not in selected:
                selected.append(c)
            if len(selected) >= top_k:
                break

    print(f"  选中 {len(selected)} 个")
    return selected


def _make_model(name: str):
    if name == "xgb":
        if not HAS_XGB:
            return None, None
        return xgb.XGBRegressor(random_state=42, n_jobs=-1, verbosity=0), {
            "n_estimators": [100, 200, 300, 500],
            "max_depth": [3, 4, 5, 6, 7],
            "learning_rate": [0.01, 0.03, 0.05, 0.1, 0.2],
            "subsample": [0.7, 0.8, 0.9, 1.0],
            "colsample_bytree": [0.7, 0.8, 0.9, 1.0],
            "min_child_weight": [1, 3, 5, 10],
            "reg_alpha": [0, 0.1, 0.5, 1],
            "reg_lambda": [0.5, 1, 2, 5],
        }
    if name == "lgb":
        if not HAS_LGB:
            return None, None
        return lgb.LGBMRegressor(random_state=42, n_jobs=-1, verbosity=-1, force_col_wise=True), {
            "n_estimators": [100, 200, 300, 500],
            "max_depth": [3, 4, 5, 6, 7, -1],
            "learning_rate": [0.01, 0.03, 0.05, 0.1, 0.2],
            "num_leaves": [15, 31, 50, 100, 200],
            "subsample": [0.7, 0.8, 0.9, 1.0],
            "colsample_bytree": [0.7, 0.8, 0.9, 1.0],
            "min_child_samples": [10, 20, 50, 100],
            "reg_alpha": [0, 0.1, 0.5, 1],
            "reg_lambda": [0, 0.1, 0.5, 1],
        }
    raise ValueError(f"未知模型: {name}")


def _sample_params(param_dist: dict, n_iter: int, rng: np.random.RandomState) -> list[dict]:
    keys = list(param_dist)
    return [{k: rng.choice(param_dist[k]).item() for k in keys} for _ in range(n_iter)]


def tune_model_foldwise(name: str, X: pd.DataFrame, y: pd.Series, dates: pd.Series,
                        n_iter: int = 30, top_k: int = 30):
    """折内筛选 + 随机搜索（TimeSeriesSplit，3 折）

    与旧版 RandomizedSearchCV 的差别：每一折的验证数据绝不参与该折的特征
    选择与中位数拟合。候选参数组一次性采样、跨折取平均分（语义同旧版）。
    返回 (best_params, cv_rmse, fold_feature_lists)
    """
    model_cls, param_dist = _make_model(name)
    if model_cls is None:
        print(f"{name.upper()} 未安装，跳过")
        return None, None, []

    rng = np.random.RandomState(42)
    candidates = _sample_params(param_dist, n_iter, rng)

    tscv = TimeSeriesSplit(n_splits=3)
    fold_scores: list[list[float]] = [[] for _ in candidates]
    fold_features = []

    for fi, (tr_idx, va_idx) in enumerate(tscv.split(X), 1):
        X_tr_raw, y_tr = X.iloc[tr_idx], y.iloc[tr_idx]
        X_va_raw, y_va = X.iloc[va_idx], y.iloc[va_idx]
        d_tr = dates.iloc[tr_idx].reset_index(drop=True)
        X_tr_raw = X_tr_raw.reset_index(drop=True)
        X_va_raw = X_va_raw.reset_index(drop=True)

        # 折内筛选：只看本折训练段（选择前用【折内】中位数填补——MI/RF 不接受 NaN，
        # 且填补统计量同样不得来自全量/验证折）
        med_sel = X_tr_raw.replace([np.inf, -np.inf], np.nan).median()
        # 防御：本折训练段仍全空的列（理论上 load 阶段已丢）一并丢弃
        fold_all_nan = [c for c in X_tr_raw.columns if X_tr_raw[c].notna().sum() == 0]
        X_tr_use = X_tr_raw.drop(columns=fold_all_nan) if fold_all_nan else X_tr_raw
        if fold_all_nan:
            print(f"    fold{fi} 丢弃本折全空列: {fold_all_nan}")
        X_tr_sel = X_tr_use.replace([np.inf, -np.inf], np.nan).fillna(med_sel)
        selected = select_features(X_tr_sel, y_tr.reset_index(drop=True), d_tr,
                                   list(X_tr_sel.columns), top_k)
        fold_features.append(selected)

        med = med_sel.reindex(selected)
        X_tr = X_tr_raw[selected].replace([np.inf, -np.inf], np.nan).fillna(med).values
        X_va = X_va_raw[selected].replace([np.inf, -np.inf], np.nan).fillna(med).values

        for ci, params in enumerate(candidates):
            m = model_cls.set_params(**params)
            m.fit(X_tr, y_tr.values)
            pred = m.predict(X_va)
            fold_scores[ci].append(float(np.mean((pred - y_va.values) ** 2)))
        print(f"  fold {fi}/3 完成（折内选出 {len(selected)} 特征）")

    mean_mse = [float(np.mean(s)) for s in fold_scores]
    best_ci = int(np.argmin(mean_mse))
    best_params = candidates[best_ci]
    cv_rmse = float(np.sqrt(mean_mse[best_ci]))
    print(f"{name.upper()} 最佳参数: {best_params}")
    print(f"{name.upper()} 折内 CV RMSE: {cv_rmse:.6f}")
    return best_params, cv_rmse, fold_features


def daily_rank_ic(pred, y, dates, min_pool: int = 20) -> tuple[float, float, int]:
    """按交易日的横截面 Spearman IC 均值（与 auto_iterate / 生产台账同一口径）

    【2026-11-27 1.1.170】旧实现用 pooled Spearman：把整段留出期所有行混在一起
    排一次序，等于把「不同日期的收益水平差异」也算成预测能力（A 股 10 日收益跨
    日期可差 20 个百分点），实测把真实 0.0x 的 IC 抬成 0.3891，并据此晋升模型。
    现在改为：逐日截面 IC → 取均值，同时给出标准差与有效天数，供判断稳定性。
    """
    s = pd.DataFrame({"p": np.asarray(pred), "y": np.asarray(y),
                      "d": np.asarray(dates)}).dropna()
    ics = []
    for _, g in s.groupby("d"):
        if len(g) < min_pool:
            continue
        ic = spearmanr(g["p"], g["y"])[0]
        if not np.isnan(ic):
            ics.append(float(ic))
    if not ics:
        return float("nan"), float("nan"), 0
    mean_ic = float(np.mean(ics))
    std_ic = float(np.std(ics, ddof=1)) if len(ics) > 1 else float("nan")
    return mean_ic, std_ic, len(ics)


def _label_horizon(target: str, default: int = 10) -> int:
    """从 target 名解析持有期（excess_ret_10d → 10）"""
    import re
    m = re.search(r"(\d+)d$", target)
    return int(m.group(1)) if m else default


def main():
    import argparse
    ap = argparse.ArgumentParser(description="特征选择 + 超参调优（折内筛选版）")
    ap.add_argument("--data", required=True, help="parquet 文件名（不含扩展名）")
    ap.add_argument("--target", default="forward_ret_5d")
    ap.add_argument("--top-k", type=int, default=30, help="最终保留特征数")
    ap.add_argument("--n-iter", type=int, default=30, help="随机搜索迭代数")
    ap.add_argument("--models", default="xgb,lgb", help="要调优的模型")
    ap.add_argument("--holdout-frac", type=float, default=0.2,
                    help="按交易日留出比例（默认 0.2，只用于最终评估）")
    ap.add_argument("--purge-days", type=int, default=None,
                    help="purge 天数：训练段末尾剔除的交易日数（默认=标签持有期，"
                         "防止训练样本的标签跨入留出段）")
    ap.add_argument("--out-name", default=None,
                    help="输出文件名后缀（默认随 --data；生产脚本读 selected_features_training_data_fund.json 时用它对齐）")
    args = ap.parse_args()

    out_name = args.out_name or args.data

    print(f"加载 {args.data}...")
    X, y, dates, feature_names = load_and_prepare(args.data, args.target)
    print(f"样本: {len(X)}, 原始特征: {len(feature_names)}（标签列已动态排除）")

    # 0. 按交易日划分：训练段 / 留出段（留出段绝不参与筛选与调参）
    unique_days = sorted(dates.unique())
    cut = max(1, int(len(unique_days) * (1 - args.holdout_frac)))
    horizon = _label_horizon(args.target)
    purge = horizon if args.purge_days is None else int(args.purge_days)

    # purge：训练段末尾剔除 h 个交易日。这些样本的标签（未来 h 日收益）落在留出
    # 段内，保留就等于让训练集「看见」留出段的收益。
    train_day_list = unique_days[:cut]
    if purge > 0 and len(train_day_list) > purge + 1:
        train_day_list = train_day_list[:-purge]
    train_days = set(train_day_list)
    train_mask = dates.isin(train_days).values
    X_tr_all, y_tr_all, d_tr_all = X[train_mask], y[train_mask], dates[train_mask]
    X_ho_raw, y_ho = X[~train_mask], y[~train_mask]
    d_ho = dates[~train_mask]
    print(f"训练段: {len(train_days)} 个交易日 / {train_mask.sum()} 行（已 purge {purge} 日）；"
          f"留出段: {len(unique_days[cut:])} 个交易日 / {(~train_mask).sum()} 行（"
          f"{unique_days[cut]} ~ {unique_days[-1]}）")

    # 1. 折内筛选 + 超参调优（只在训练段）
    model_list = [m.strip() for m in args.models.split(",") if m.strip()]
    best_params = {}
    cv_metrics = {}
    for m in model_list:
        params, cv_rmse, _ = tune_model_foldwise(
            m, X_tr_all.reset_index(drop=True), y_tr_all.reset_index(drop=True),
            d_tr_all.reset_index(drop=True), args.n_iter, args.top_k)
        if params:
            best_params[m] = params
            cv_metrics[m] = {"cv_rmse": cv_rmse}

    # 2. 最终特征列表：在整个训练段上选出（供生产用）
    print("在训练段上做最终特征选择...")
    med_full = X_tr_all.replace([np.inf, -np.inf], np.nan).median()
    X_tr_filled = X_tr_all.replace([np.inf, -np.inf], np.nan).fillna(med_full)
    selected = select_features(X_tr_filled, y_tr_all.reset_index(drop=True),
                               d_tr_all.reset_index(drop=True),
                               list(X_tr_filled.columns), args.top_k)

    # 3. 留出段最终评估（诚实样本外指标）
    X_ho = X_ho_raw[selected].replace([np.inf, -np.inf], np.nan).fillna(med_full[selected])
    for m in best_params:
        model_cls, _ = _make_model(m)
        model = model_cls.set_params(**best_params[m])
        model.fit(X_tr_filled[selected].values, y_tr_all.values)
        pred = model.predict(X_ho.values)
        rmse = float(np.sqrt(np.mean((pred - y_ho.values) ** 2)))
        from scipy.stats import spearmanr as _sp
        # 主指标：日频横截面 IC 均值（purged 口径）；pooled 只作参考，不再用于决策
        ic, ic_std, ic_days = daily_rank_ic(pred, y_ho.values, d_ho.values)
        ic_pooled = float(_sp(pred, y_ho.values)[0])
        cv_metrics[m]["holdout_rmse"] = rmse
        cv_metrics[m]["holdout_ic"] = ic
        cv_metrics[m]["holdout_ic_std"] = ic_std
        cv_metrics[m]["holdout_ic_days"] = ic_days
        cv_metrics[m]["holdout_ic_pooled"] = ic_pooled
        cv_metrics[m]["purge_days"] = purge
        cv_metrics[m]["label_horizon"] = horizon
        cv_metrics[m]["ic_kind"] = "daily_rank_ic_purged"
        print(f"{m.upper()} 留出段 RMSE: {rmse:.6f}  "
              f"日频IC: {ic:.4f}（std {ic_std:.4f} / {ic_days} 日）  "
              f"pooled参考: {ic_pooled:.4f}")

    # 4. 产出（--out-name 可对齐生产脚本读取的固定文件名）
    out_feat = MODEL_DIR / f"selected_features_{out_name}.json"
    with open(out_feat, "w", encoding="utf-8") as f:
        json.dump({"features": selected, "target": args.target,
                   "created_at": datetime.now().isoformat(),
                   "note": "fold-aware selection; labels dynamically excluded; "
                           f"data={args.data}"},
                  f, ensure_ascii=False, indent=2)

    out_params = MODEL_DIR / f"best_params_{out_name}.json"
    with open(out_params, "w", encoding="utf-8") as f:
        json.dump({"params": best_params, "metrics": cv_metrics,
                   "created_at": datetime.now().isoformat()},
                  f, ensure_ascii=False, indent=2)

    print(f"\n=== 完成 ===")
    print(f"选中特征: {out_feat}")
    print(f"最佳参数: {out_params}")
    for m, p in best_params.items():
        print(f"  {m}: {p}")


if __name__ == "__main__":
    main()
