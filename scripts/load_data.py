#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
数据加载与预处理脚本
加载股票日线数据、因子数据，进行清洗、标准化、特征工程、因子中性化
"""
from __future__ import annotations

import os
import sys
import sqlite3
import pandas as pd
import numpy as np
from datetime import datetime, timedelta
from pathlib import Path
from typing import List, Optional

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
DB_PATH = ROOT / "data" / "quant_data.db"


# ============================================================
# 技术指标与中性化：唯一口径在 feature_pipeline.py（2026-11-23 体检收敛）
# 训练侧必须与推理侧(daily_selection.py)使用同一实现，禁止再在本文件复制公式。
# ============================================================

from feature_pipeline import (  # noqa: F401  (再导出，保持旧导入兼容)
    industry_neutralize,
    market_cap_neutralize,
    double_neutralize,
    neutralize_pipeline,
    neutralize_factor_per_day,
    compute_technical_indicators,
    assert_no_label_leakage,
    label_leakage_check,
    drop_absolute_scale_cols,
)


def load_price_data(start_date: str = "2020-01-01", end_date: str = None) -> pd.DataFrame:
    """从数据库加载价格数据"""
    if end_date is None:
        end_date = datetime.now().strftime("%Y-%m-%d")
    
    conn = sqlite3.connect(DB_PATH)
    
    # 尝试从 signal_quote 表加载
    query = f"""
    SELECT trade_date, code, open, high, low, close, volume, amount
    FROM signal_quote
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if df.empty:
        # 尝试从 daily_k 表加载
        return load_from_daily_k(start_date, end_date)
    
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    df = df.sort_values(['trade_date', 'code']).reset_index(drop=True)
    return df


def load_from_daily_k(start_date: str, end_date: str) -> pd.DataFrame:
    """从 daily_k 表加载"""
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT trade_date, code, open, high, low, close, volume, amount
    FROM daily_k
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if df.empty:
        return pd.DataFrame()
    
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    df = df.sort_values(['trade_date', 'code']).reset_index(drop=True)
    return df


def load_factor_data(start_date: str = "2020-01-01", end_date: str = None) -> pd.DataFrame:
    """加载因子数据"""
    if end_date is None:
        end_date = datetime.now().strftime("%Y-%m-%d")
    
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT trade_date, code, momentum_20, ma_position_20, volatility_20, amount_ratio_5_20
    FROM signal_row
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if df.empty:
        return pd.DataFrame()
    
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    df = df.sort_values(['trade_date', 'code']).reset_index(drop=True)
    return df


def load_fundamental_data(start_date: str = "2020-01-01", end_date: str = None) -> pd.DataFrame:
    """加载基本面因子数据"""
    if end_date is None:
        end_date = datetime.now().strftime("%Y-%m-%d")
    
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT trade_date, code, pe_ttm, pb_lf, ps_ttm, pcf_ttm,
           roe, roa, gross_margin, net_margin, op_margin,
           revenue_yoy, profit_yoy, dividend_yield
    FROM daily_fundamental
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if df.empty:
        return pd.DataFrame()
    
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    df = df.sort_values(['trade_date', 'code']).reset_index(drop=True)
    return df


def load_industry_data(trade_date: str) -> pd.DataFrame:
    """加载行业分类数据"""
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT code, industry_sw1 
    FROM stock_industry 
    WHERE trade_date <= '{trade_date}'
    ORDER BY trade_date DESC
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if df.empty:
        return pd.DataFrame()
    
    # 取每只股票最近的行业分类
    df = df.drop_duplicates(subset='code', keep='first')
    return df


def load_market_cap_data(trade_date: str) -> pd.DataFrame:
    """加载市值数据（单日）"""
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT code, total_mv 
    FROM daily_basic 
    WHERE trade_date = '{trade_date}'
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    return df


def load_industry_data_all(start_date: str, end_date: str) -> pd.DataFrame:
    """加载全期间行业分类数据（保留 trade_date，供 PIT as-of 对齐）

    2026-11-23 体检修复：旧实现取「区间内每只股票最新一次分类」按 code 直接
    合并，等于把区间末的行业倒灌给全部历史样本（前视偏差）。现在保留
    trade_date 全部记录，由 prepare_training_data 用 merge_asof 做
    「不晚于样本日的最新分类」对齐。
    """
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT trade_date, code, industry_sw1
    FROM stock_industry
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()

    if df.empty:
        return pd.DataFrame()

    df['trade_date'] = pd.to_datetime(df['trade_date'])
    # 同一 (trade_date, code) 只保留一条（防脏数据重复行）
    df = df.drop_duplicates(subset=['trade_date', 'code'], keep='last')
    return df.sort_values(['trade_date', 'code']).reset_index(drop=True)


def load_market_cap_data_all(start_date: str, end_date: str) -> pd.DataFrame:
    """加载全期间市值数据"""
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT trade_date, code, total_mv 
    FROM daily_basic 
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()
    
    if not df.empty:
        df['trade_date'] = pd.to_datetime(df['trade_date'])
    
    return df


def load_adj_factor_all(start_date: str, end_date: str) -> pd.DataFrame:
    """加载全期间复权因子（表 adj_factor: code/date/factor/version）

    2026-11-27 1.1.170：标签与训练技术指标此前用不复权 close 计算，除权日会造出
    假跳空（实测 600660 于 2026-09-24 分红，close 53.80 → 52.47，−2.5% 是除息
    不是下跌）。一年一次、每票都会撞上，直接污染 mom_20/mom_60 与 forward_ret。
    这里统一取复权因子，由 attach_adj_close 按 as-of 对齐后生成 adj_close。
    """
    conn = sqlite3.connect(DB_PATH)
    query = f"""
    SELECT date AS trade_date, code, factor
    FROM adj_factor
    WHERE date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY date, code
    """
    df = pd.read_sql_query(query, conn)
    conn.close()

    if df.empty:
        return df

    df['trade_date'] = pd.to_datetime(df['trade_date'])
    # 同 (date, code) 可能存多版本，取最后写入的一条
    df = df.drop_duplicates(subset=['trade_date', 'code'], keep='last')
    return df.sort_values(['trade_date', 'code']).reset_index(drop=True)


def attach_adj_close(df: pd.DataFrame, start_date: str, end_date: str) -> pd.DataFrame:
    """按 as-of 对齐复权因子，生成 adj_close（缺失退回 close 并打印缺失量）"""
    out = df.copy()
    out['trade_date'] = pd.to_datetime(out['trade_date'])

    # 往前多取 90 天，保证区间首日的每只票都能 as-of 到最近一次因子
    lookback = (pd.to_datetime(start_date) - pd.Timedelta(days=90)).strftime('%Y-%m-%d')
    adj = load_adj_factor_all(lookback, end_date)

    if adj.empty:
        out['adj_close'] = out['close']
        print("  [复权] adj_factor 无数据，adj_close 退回 close（标签仍为不复权口径）")
        return out

    out = pd.merge_asof(
        out.sort_values(['trade_date', 'code']),
        adj.sort_values(['trade_date', 'code']),
        on='trade_date', by='code', direction='backward',
    )
    out['adj_close'] = out['close'] * out['factor']
    missing = int(out['adj_close'].isna().sum())
    if missing:
        out['adj_close'] = out['adj_close'].fillna(out['close'])
    print(f"  [复权] adj_close 就绪：{out['code'].nunique()} 只，"
          f"因子缺失 {missing} 行（{missing / len(out):.2%}，已退回 close）")
    return out


def compute_forward_returns(df: pd.DataFrame, horizons: list = [5, 10, 20]) -> pd.DataFrame:
    """计算未来收益率（用于标签）

    价格口径：优先 adj_close（复权），缺失退回 close。不复权价在除权日会产生
    系统性假负收益，是标签噪声的主要来源之一。
    """
    df = df.copy()
    df = df.sort_values(['code', 'trade_date']).reset_index(drop=True)
    px = 'adj_close' if 'adj_close' in df.columns else 'close'

    for h in horizons:
        df[f'forward_ret_{h}d'] = df.groupby('code')[px].transform(
            lambda x: x.shift(-h) / x - 1
        )

    return df


def prepare_training_data(
    start_date: str = "2020-01-01",
    end_date: str = None,
    horizons: list = [5, 10, 20]
) -> pd.DataFrame:
    """准备训练数据"""
    print(f"加载价格数据: {start_date} 到 {end_date or '今天'}")
    price_df = load_price_data(start_date, end_date)
    
    if price_df.empty:
        raise ValueError("无价格数据")
    
    print(f"价格数据: {len(price_df)} 行, {price_df['code'].nunique()} 只股票")

    print("对齐复权因子（生成 adj_close）...")
    price_df = attach_adj_close(price_df, start_date, end_date or price_df['trade_date'].max().strftime('%Y-%m-%d'))

    print("计算技术指标...")
    price_df = compute_technical_indicators(price_df)

    # 剔除绝对量级列（价格水平/成交量原值 → 横截面伪因子，见 feature_pipeline 注释）
    price_df, dropped = drop_absolute_scale_cols(price_df)
    print(f"剔除绝对量级列 {len(dropped)} 个: {dropped}")
    print(f"技术指标后列名: {list(price_df.columns)}")
    print(f"是否有code列: {'code' in price_df.columns}")
    
    print("计算未来收益率...")
    price_df = compute_forward_returns(price_df, horizons)
    
    print("加载因子数据...")
    factor_df = load_factor_data(start_date, end_date)
    
    if not factor_df.empty:
        print(f"因子数据: {len(factor_df)} 行")
        # 合并因子数据
        price_df = price_df.merge(
            factor_df,
            on=['trade_date', 'code'],
            how='left'
        )
    
    # 加载基本面数据
    print("加载基本面数据...")
    fundamental_df = load_fundamental_data(start_date, end_date)
    
    if not fundamental_df.empty:
        print(f"基本面数据: {len(fundamental_df)} 行")
        price_df = price_df.merge(
            fundamental_df,
            on=['trade_date', 'code'],
            how='left'
        )
    
    # 加载行业分类数据（全期间，PIT as-of：每个样本日取不晚于该日的最新分类）
    # 2026-11-23 体检修复：旧实现按 code 直接合并区间末分类，历史样本拿到
    # 「未来」的行业归属（前视偏差）。
    print("加载行业分类数据(PIT as-of)...")
    industry_df = load_industry_data_all(start_date, end_date)

    if not industry_df.empty:
        print(f"行业分类数据: {len(industry_df)} 行")
        price_df = pd.merge_asof(
            price_df.sort_values('trade_date'),
            industry_df.sort_values('trade_date'),
            on='trade_date',
            by='code',
            direction='backward',
        )
    
    # 加载市值数据（每日）
    print("加载市值数据...")
    mcap_df = load_market_cap_data_all(start_date, end_date)
    
    if not mcap_df.empty:
        print(f"市值数据: {len(mcap_df)} 行")
        price_df = price_df.merge(
            mcap_df,
            on=['trade_date', 'code'],
            how='left'
        )
    
    # 因子中性化（每日截面进行行业+市值中性化）
    print("因子中性化处理...")
    price_df = neutralize_factor_per_day(price_df)
    
    # 删除缺失值过多的行（adj_close / factor 是价格中间量，绝不可进特征）
    feature_cols = [c for c in price_df.columns if c not in [
        'trade_date', 'code', 'open', 'high', 'low', 'close',
        'adj_close', 'factor', 'volume', 'amount', 'name', 'industry_sw1',
        'forward_ret_5d', 'forward_ret_10d', 'forward_ret_20d'
    ]]
    
    # 只保留有足够特征的行
    min_features = len(feature_cols) * 0.5
    price_df['feature_count'] = price_df[feature_cols].notna().sum(axis=1)
    price_df = price_df[price_df['feature_count'] >= min_features].copy()
    price_df.drop('feature_count', axis=1, inplace=True)
    
    # 删除目标列为空的行（最后几个交易日没有未来收益）
    target_cols = [f'forward_ret_{h}d' for h in horizons]
    price_df = price_df.dropna(subset=target_cols, how='all')

    # adj_close / factor 已完成使命（算标签与指标），落盘前剔除，防止下游误当特征
    price_df = price_df.drop(columns=[c for c in ('adj_close', 'factor') if c in price_df.columns])
    
    print(f"最终训练数据: {len(price_df)} 行, {len(feature_cols)} 个特征")
    return price_df


def save_processed_data(df: pd.DataFrame, name: str = "training_data"):
    """保存处理后的数据"""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    path = DATA_DIR / f"{name}.parquet"
    df.to_parquet(path, index=False)
    print(f"数据已保存到: {path}")
    return path


if __name__ == "__main__":
    import argparse
    
    parser = argparse.ArgumentParser(description="准备训练数据")
    parser.add_argument("--start", default="2020-01-01", help="开始日期")
    parser.add_argument("--end", default=None, help="结束日期")
    parser.add_argument("--horizons", default="5,10,20", help="预测周期")
    parser.add_argument("--output", default="training_data", help="输出文件名")
    
    args = parser.parse_args()
    
    horizons = [int(h) for h in args.horizons.split(",")]
    
    df = prepare_training_data(args.start, args.end, horizons)
    save_processed_data(df, args.output)
    
    print("数据准备完成!")