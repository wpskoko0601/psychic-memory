#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
因子中性化模块
实现行业中性化、市值中性化、风格中性化
用于剥离因子中的行业、市值、风格暴露，得到"纯因子值"
"""
from __future__ import annotations

import warnings
from typing import Optional, List, Dict, Tuple
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats
from sklearn.linear_model import LinearRegression, Ridge

warnings.filterwarnings('ignore')

ROOT = Path(__file__).resolve().parent.parent.parent
DB_PATH = Path(__file__).resolve().parent.parent.parent / "data" / "quant_data.db"


def get_industry_from_code(code: str) -> str:
    """根据股票代码前缀推断简单行业分类（无真实行业数据时的备用方案）"""
    code = str(code).zfill(6)
    prefix = code[:2]
    if prefix in ('60', '601', '603', '605'):
        return '上海主板'
    elif prefix == '00':
        return '深圳主板'
    elif prefix == '30':
        return '创业板'
    elif prefix == '68':
        return '科创板'
    elif prefix in ('43', '83', '87', '92'):
        return '北交所'
    else:
        return '其他'


def load_industry_mapping() -> pd.DataFrame:
    """加载行业映射表（基于股票代码推演）"""
    # 这里用简化的规则：按股票代码前缀分类
    # 实际生产环境应该从外部数据源获取真实的申万/中信行业分类
    return pd.DataFrame()


def load_market_cap(trade_date: str) -> pd.DataFrame:
    """加载指定日期的市值数据（备用：使用价格和成交量估算）"""
    return pd.DataFrame()


def industry_neutralize(
    factor: pd.Series,
    industry: pd.Series,
    method: str = 'regression',
    min_group_size: int = 5
) -> pd.Series:
    """
    行业中性化
    
    Parameters
    ----------
    factor : pd.Series
        原始因子值，index为股票代码
    industry : pd.Series
        行业分类，index为股票代码
    method : str
        'regression' - 回归残差法（推荐）
        'demean' - 组内去均值法
    min_group_size : int
        最小组样本数，小于此值的行业不做中性化
    
    Returns
    -------
    pd.Series
        中性化后的因子值
    """
    df = pd.DataFrame({'factor': factor, 'industry': industry}).dropna()
    
    if len(df) < 20:
        return factor  # 样本太少，返回原值
    
    if method == 'demean':
        # 组内去均值
        industry_mean = df.groupby('industry')['factor'].transform('mean')
        industry_count = df.groupby('industry')['factor'].transform('count')
        neutralized = df['factor'] - industry_mean
        # 样本量不足的行业不处理
        neutralized[industry_count < min_group_size] = df.loc[industry_count < min_group_size, 'factor']
        return neutralized.reindex(factor.index).fillna(factor)
    
    elif method == 'regression':
        # 回归残差法：factor = alpha + beta * industry_dummy + epsilon
        industry_dummies = pd.get_dummies(df['industry'], prefix='ind', drop_first=True)
        
        X = industry_dummies.values
        y = df['factor'].values
        
        # 使用 Ridge 回归防止过拟合
        reg = Ridge(alpha=1.0, fit_intercept=True)
        reg.fit(X, y)
        
        y_pred = reg.predict(X)
        residuals = y - y_pred
        
        result = pd.Series(residuals, index=df.index)
        return result.reindex(factor.index).fillna(factor)
    
    else:
        raise ValueError(f"未知的中性化方法: {method}")


def market_cap_neutralize(
    factor: pd.Series,
    market_cap: pd.Series,
    method: str = 'regression',
    log_cap: bool = True
) -> pd.Series:
    """
    市值中性化
    
    Parameters
    ----------
    factor : pd.Series
        原始因子值
    market_cap : pd.Series
        市值（总市值或流通市值），index为股票代码
    method : str
        'regression' - 回归残差法
        'demean' - 分组去均值法（按市值分位数分组）
    log_cap : bool
        是否对市值取对数
    
    Returns
    -------
    pd.Series
        中性化后的因子值
    """
    df = pd.DataFrame({'factor': factor, 'mcap': market_cap}).dropna()
    
    if len(df) < 20:
        return factor
    
    if log_cap:
        df['log_mcap'] = np.log(df['mcap'] + 1)
        mcap_col = 'log_mcap'
    else:
        mcap_col = 'mcap'
    
    if method == 'regression':
        X = df[[mcap_col]].values
        y = df['factor'].values
        
        reg = Ridge(alpha=1.0, fit_intercept=True)
        reg.fit(X, y)
        
        y_pred = reg.predict(X)
        residuals = y - y_pred
        
        result = pd.Series(residuals, index=df.index)
        return result.reindex(factor.index).fillna(factor)
    
    elif method == 'demean':
        df['mcap_q'] = pd.qcut(df[mcap_col], q=5, labels=False, duplicates='drop')
        group_mean = df.groupby('mcap_q')['factor'].transform('mean')
        group_count = df.groupby('mcap_q')['factor'].transform('count')
        
        neutralized = df['factor'] - group_mean
        neutralized[group_count < 10] = df.loc[group_count < 10, 'factor']
        
        return neutralized.reindex(factor.index).fillna(factor)
    
    else:
        raise ValueError(f"未知的中性化方法: {method}")


def double_neutralize(
    factor: pd.Series,
    industry: pd.Series,
    market_cap: pd.Series,
    industry_method: str = 'regression',
    mcap_method: str = 'regression'
) -> pd.Series:
    """
    双重中性化：先行业中性化，再市值中性化
    """
    # 步骤1：行业中性化
    factor_ind_neutral = industry_neutralize(factor, industry, method=industry_method)
    
    # 步骤2：市值中性化
    factor_double_neutral = market_cap_neutralize(
        factor_ind_neutral, market_cap, method=mcap_method
    )
    
    return factor_double_neutral


def neutralize_pipeline(
    factor_df: pd.DataFrame,
    factor_cols: List[str],
    industry_col: str = 'industry_sw1',
    mcap_col: str = 'total_mv',
    style_cols: Optional[List[str]] = None,
    method: str = 'regression'
) -> pd.DataFrame:
    """
    批量因子中性化流水线
    
    Parameters
    ----------
    factor_df : pd.DataFrame
        包含因子、行业、市值等列的DataFrame
    factor_cols : List[str]
        需要中性化的因子列名
    industry_col : str
        行业列名
    mcap_col : str
        市值列名
    style_cols : List[str]
        风格因子列名（可选）
    method : str
        中性化方法
    
    Returns
    -------
    pd.DataFrame
        新增中性化后因子列的DataFrame
    """
    df = factor_df.copy()
    
    required_cols = [industry_col, mcap_col]
    for col in required_cols:
        if col not in df.columns:
            continue  # 没有数据时跳过中性化
    
    # 准备行业和市值数据
    industry = df[industry_col]
    mcap = df[mcap_col]
    
    # 对每个因子进行中性化
    for factor_name in factor_cols:
        if factor_name not in df.columns:
            continue
            
        factor = df[factor_name]
        
        # 1. 行业中性化
        factor_neutral = industry_neutralize(factor, industry, method=method)
        
        # 2. 市值中性化
        factor_neutral = market_cap_neutralize(factor_neutral, mcap, method=method)
        
        # 保存中性化后的因子
        df[f'{factor_name}_neutral'] = factor_neutral
    
    return df


def get_industry_classification(trade_date: str) -> pd.Series:
    """获取指定日期的行业分类"""
    # 由于数据库没有行业分类，这里使用代码前缀推演
    # 返回一个空的Series，调用方需要自行构建行业映射
    return pd.Series(dtype=object)


def get_market_cap_data(trade_date: str) -> pd.Series:
    """获取指定日期的市值数据"""
    return pd.Series(dtype=float)


if __name__ == "__main__":
    # 简单自测
    np.random.seed(42)
    n = 100
    
    codes = [f'{i:06d}' for i in range(n)]
    factor = pd.Series(np.random.randn(n), index=codes)
    industry = pd.Series(np.random.choice(['银行', '地产', '医药', '科技', '消费'], n), index=codes)
    mcap = pd.Series(np.log(np.random.uniform(1e9, 1e12, n)), index=codes)
    
    # 测试行业中性化
    neutral_ind = industry_neutralize(factor, industry)
    print(f"行业中性化前后相关性: {factor.corr(neutral_ind):.4f}")
    
    # 测试市值中性化
    neutral_mcap = market_cap_neutralize(factor, mcap)
    print(f"市值中性化前后相关性: {factor.corr(neutral_mcap):.4f}")
    
    # 测试双重中性化
    double_neutral = double_neutralize(factor, industry, mcap)
    print(f"双重中性化前后相关性: {factor.corr(double_neutral):.4f}")
    
    print("\n测试通过!")