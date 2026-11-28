#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""共享特征流水线（训练/推理唯一口径）

2026-11-23 体检修复：此前 load_data.py（训练侧）与 daily_selection.py（推理侧）
各自实现技术指标和中性化，存在两类口径漂移：
  1. turnover 公式完全不同：
     训练侧 volume/amount*close，推理侧 amount/(close*1e8)；
  2. ma_pos/rsi/bb_pos/vol_ratio 分母 epsilon 差异（1e-8）。
本模块以【训练侧公式为准】（已训练模型是在这套口径上拟合的，推理必须一致），
两个脚本一律从这里导入，禁止再各自复制。

已知口径注记（暂不改动，避免破坏已训练模型）：
- turnover 实际是 close/vwap 类价格比特征，不是真实换手率
  （真实换手率需要流通股本）。等下次重训时再改名/换公式。
- 因子中性化依赖的 stock_industry 表当前内容是板块名而非申万行业
  （2026-11-23 体检发现），中性化效果有限，待行业数据修复后重训。
"""
from __future__ import annotations

from typing import List, Optional

import numpy as np
import pandas as pd

# 前视标签列名模式：任何特征筛选/特征工程都必须排除它们
LABEL_COLS = (
    "forward_ret_5d", "forward_ret_10d", "forward_ret_20d",
    "excess_ret_10d", "excess_ret_5d", "excess_ret_20d",
)


def label_leakage_check(feature_cols: List[str]) -> List[str]:
    """返回 feature_cols 中混入的标签列（应为空列表）。

    规则：精确命中 LABEL_COLS，或列名含 forward_ret / excess_ret 前缀。
    """
    leaked = []
    for c in feature_cols:
        if c in LABEL_COLS or c.startswith(("forward_ret", "excess_ret")):
            leaked.append(c)
    return leaked


def assert_no_label_leakage(feature_cols: List[str]) -> None:
    """断言特征列不含标签列，含则直接抛错（防前视）。"""
    leaked = label_leakage_check(feature_cols)
    if leaked:
        raise ValueError(f"特征列混入标签列（前视偏差）: {leaked}")


# ============================================================
# 【2026-11-27 1.1.170】跨股票不可比的「绝对量级」列 —— 横截面伪因子
# ============================================================
# 这是本次评估修复的核心发现：ma_5/ma_10/ma_20/ma_60、bb_mid/upper/lower/std、
# macd 系列是「价格水平/价差」原值，vol_ma_5/vol_ma_20 是成交量原值。在横截面上
# 排序它们，等于按「谁股价高、谁成交量」排序，与未来收益的负相关纯属伪关系。
# 实测（2026-07~11 全池日频 rank IC）：vol_60 −0.33、vol_20 −0.21、bb_std −0.17、
# ma_5 −0.14、bb_mid/ma_20 −0.13；而选中的 56 个特征里这类列占 16 个（29%），
# 直接把模型留出段 IC 带到 −0.19（t=−12.9，显著反向）。
# 正确形态是比值：ma_pos_5/ma_pos_20（价格相对均线）、bb_pos（布林带内位置）、
# vol_ratio（量比）、mom_*（收益率）、turnover、rsi_14 —— 这些跨股票可比，全部保留。
ABSOLUTE_SCALE_COLS = (
    "ma_5", "ma_10", "ma_20", "ma_60",
    "bb_mid", "bb_upper", "bb_lower", "bb_std",
    "macd", "macd_signal", "macd_hist",
    "vol_ma_5", "vol_ma_20",
)


def drop_absolute_scale_cols(df: pd.DataFrame, extra: tuple = ()) -> tuple[pd.DataFrame, list]:
    """剔除绝对量级列（同时剔除调用方指定的额外列），返回 (df, 被剔除列名)"""
    cols = [c for c in list(ABSOLUTE_SCALE_COLS) + list(extra) if c in df.columns]
    if not cols:
        return df, []
    return df.drop(columns=cols), cols


def compute_technical_indicators(df: pd.DataFrame, min_history: int = 0) -> pd.DataFrame:
    """计算技术指标（训练侧口径，canonical）。

    min_history: 每只股票最少历史行数，不足则整只跳过（不产生半截特征）。
    训练路径用默认 0（保持历史行为）；推理路径传 20。
    """
    df = df.copy()
    df = df.sort_values(['code', 'trade_date']).reset_index(drop=True)

    # 【2026-11-27 1.1.170】价格口径：优先复权收盘价（adj_close）。
    # 不复权价在除权日会造出假跳空，把 mom/ma_pos/rsi 全部污染一次（每年每票至少一次）。
    # 调用方负责在 df 里提供 adj_close；缺失时退回 close，行为与旧版一致。
    px_col = "adj_close" if ("adj_close" in df.columns and df["adj_close"].notna().any()) else "close"

    codes = df['code'].unique()
    results = []

    for code in codes:
        g = df[df['code'] == code].copy()
        g = g.sort_values('trade_date').reset_index(drop=True)

        if len(g) < max(min_history, 1):
            continue

        # 移动平均
        g['ma_5'] = g[px_col].rolling(5).mean()
        g['ma_10'] = g['close'].rolling(10).mean()
        g['ma_20'] = g['close'].rolling(20).mean()
        g['ma_60'] = g['close'].rolling(60).mean()

        # 均线位置
        g['ma_pos_5'] = (g[px_col] - g['ma_5']) / g['ma_5']
        g['ma_pos_20'] = (g[px_col] - g['ma_20']) / g['ma_20']

        # 动量
        g['mom_5'] = g[px_col].pct_change(5)
        g['mom_10'] = g[px_col].pct_change(10)
        g['mom_20'] = g[px_col].pct_change(20)
        g['mom_60'] = g[px_col].pct_change(60)

        # 波动率
        g['vol_5'] = g[px_col].pct_change().rolling(5).std()
        g['vol_20'] = g[px_col].pct_change().rolling(20).std()
        g['vol_60'] = g[px_col].pct_change().rolling(60).std()

        # RSI
        delta = g[px_col].diff()
        gain = delta.where(delta > 0, 0).rolling(14).mean()
        loss = (-delta.where(delta < 0, 0)).rolling(14).mean()
        rs = gain / loss
        g['rsi_14'] = 100 - (100 / (1 + rs))

        # MACD
        ema_12 = g[px_col].ewm(span=12, adjust=False).mean()
        ema_26 = g[px_col].ewm(span=26, adjust=False).mean()
        g['macd'] = ema_12 - ema_26
        g['macd_signal'] = g['macd'].ewm(span=9, adjust=False).mean()
        g['macd_hist'] = g['macd'] - g['macd_signal']

        # 布林带
        g['bb_mid'] = g[px_col].rolling(20).mean()
        g['bb_std'] = g[px_col].rolling(20).std()
        g['bb_upper'] = g['bb_mid'] + 2 * g['bb_std']
        g['bb_lower'] = g['bb_mid'] - 2 * g['bb_std']
        g['bb_pos'] = (g[px_col] - g['bb_lower']) / (g['bb_upper'] - g['bb_lower'])

        # 成交量指标
        g['vol_ma_5'] = g['volume'].rolling(5).mean()
        g['vol_ma_20'] = g['volume'].rolling(20).mean()
        g['vol_ratio'] = g['volume'] / g['vol_ma_20']

        # 换手率（canonical：训练侧口径。注意这是 close/vwap 类比值，非真实换手率）
        g['turnover'] = g['volume'] / g['amount'] * g['close'] if 'amount' in g.columns else np.nan

        results.append(g)

    if not results:
        return df.iloc[0:0].copy()
    result = pd.concat(results, ignore_index=True)
    return result


# ============================================================
# 中性化（组内去均值 + 对数市值回归残差，canonical）
# ============================================================

def industry_neutralize(factor: pd.Series, industry: pd.Series) -> pd.Series:
    """行业中性化（组内去均值法）"""
    df = pd.DataFrame({'factor': factor, 'industry': industry}).dropna()
    if len(df) < 20:
        return factor

    group_mean = df.groupby('industry')['factor'].transform('mean')
    neutralized = df['factor'] - group_mean
    return neutralized.reindex(factor.index).fillna(factor)


def market_cap_neutralize(factor: pd.Series, mcap: pd.Series) -> pd.Series:
    """市值中性化（对数市值回归残差法）"""
    df = pd.DataFrame({'factor': factor, 'log_mcap': np.log(mcap + 1)}).dropna()
    if len(df) < 20:
        return factor

    X = df[['log_mcap']].values
    y = df['factor'].values

    from sklearn.linear_model import Ridge
    reg = Ridge(alpha=1.0)
    reg.fit(X, y)
    residuals = y - reg.predict(X)

    return pd.Series(residuals, index=df.index).reindex(factor.index).fillna(factor)


def double_neutralize(factor: pd.Series, industry: pd.Series, mcap: pd.Series) -> pd.Series:
    """双重中性化：先行业中性化，再市值中性化"""
    ind_neutral = industry_neutralize(factor, industry)
    return market_cap_neutralize(ind_neutral, mcap)


def neutralize_pipeline(
    factor_df: pd.DataFrame,
    factor_cols: List[str],
    industry_col: str = 'industry_sw1',
    mcap_col: str = 'total_mv',
    style_cols: Optional[List[str]] = None,
    method: str = 'regression'
) -> pd.DataFrame:
    """批量因子中性化流水线"""
    df = factor_df.copy()

    # 检查必要列
    if 'industry_sw1' not in df.columns or 'total_mv' not in df.columns:
        print("警告: 缺少 industry_sw1 或 total_mv 列，跳过中性化")
        return df

    # 对每个因子进行中性化
    for factor_name in factor_cols:
        if factor_name not in df.columns:
            continue

        factor = df[factor_name]

        # 1. 行业中性化
        factor_neutral = industry_neutralize(factor, df['industry_sw1'])

        # 2. 市值中性化
        factor_neutral = market_cap_neutralize(factor_neutral, df['total_mv'])

        # 保存中性化后的因子
        df[f'{factor_name}_neutral'] = factor_neutral

    return df


def neutralize_factor_per_day(df: pd.DataFrame) -> pd.DataFrame:
    """每日截面进行因子中性化（行业 + 市值中性化）"""
    df = df.copy()

    # 需要中性化的因子列（技术 + 基本面）
    factor_candidates = [
        # 技术因子
        'momentum_20', 'ma_position_20', 'volatility_20', 'amount_ratio_5_20',
        # 估值因子
        'pe_ttm', 'pb_lf', 'ps_ttm', 'pcf_ttm',
        # 盈利质量
        'roe', 'roa', 'gross_margin', 'net_margin', 'op_margin',
        # 成长
        'revenue_yoy', 'profit_yoy',
        # 分红
        'dividend_yield'
    ]
    existing_factors = [c for c in factor_candidates if c in df.columns]

    if not existing_factors:
        return df

    # 检查是否有行业和市值数据用于中性化
    has_industry = 'industry_sw1' in df.columns
    has_mcap = 'total_mv' in df.columns

    if not has_industry:
        print("警告: 缺少 industry_sw1 列，跳过行业中性化")
    if not has_mcap:
        print("警告: 缺少 total_mv 列，跳过市值中性化")

    if not has_industry and not has_mcap:
        print("警告: 无行业/市值数据，跳过因子中性化")
        return df

    # 按交易日分组，每天做中性化
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    result_list = []

    for date, day_df in df.groupby('trade_date'):
        day_df = day_df.copy()

        day_industry_col = 'industry_sw1' if 'industry_sw1' in day_df.columns else None
        day_mcap_col = 'total_mv' if 'total_mv' in day_df.columns else None

        # 当日截面中：只对当日有数据的因子做中性化（非空样本>20）
        day_valid_factors = []
        for f in existing_factors:
            if f in day_df.columns:
                non_null = day_df[f].notna().sum()
                if non_null >= 20:
                    day_valid_factors.append(f)

        if day_industry_col and day_mcap_col and day_valid_factors:
            try:
                day_df = neutralize_pipeline(
                    day_df,
                    factor_cols=day_valid_factors,
                    industry_col='industry_sw1',
                    mcap_col='total_mv',
                    method='regression'
                )
                print(f"  {date}: 因子中性化完成 ({len(day_valid_factors)} 个因子)")
            except Exception as e:
                print(f"  {date}: 中性化失败: {e}")
        else:
            print(f"  {date}: 缺少行业/市值数据或有效因子，跳过中性化")

        result_list.append(day_df)

    result = pd.concat(result_list, ignore_index=True)
    return result
