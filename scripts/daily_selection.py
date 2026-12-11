#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
每日选股流水线 - 生产版（含基本面+中性化+LGB+XGB Ensemble）

2026-11-23 体检修复：
1. 技术指标/中性化改为从 feature_pipeline.py 导入（训练/推理唯一口径，
   原 turnover 公式与训练侧不一致的问题随之消除）。
2. 模型加载改为清单绑定（model_manifest.py）：sha256 + 特征列校验，
   清单不一致直接退出；无清单时 legacy mtime 模式并显著警告。
3. 缺失清单特征从「静默忽略」改为「拒绝预测」，可用
   --allow-missing-features 显式降级。
"""
from __future__ import annotations

import json
import pickle
import warnings
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data" / "processed_data"
MODEL_DIR = ROOT / "src" / "models"
DB_PATH = ROOT / "data" / "quant_data.db"
PREDICTION_DIR = ROOT / "data" / "predictions"
PREDICTION_DIR.mkdir(parents=True, exist_ok=True)

import sqlite3
import sys
import warnings

warnings.filterwarnings('ignore')

# 允许以 `python scripts/daily_selection.py` 直接运行
sys.path.insert(0, str(Path(__file__).resolve().parent))

from feature_pipeline import (  # noqa: E402
    compute_technical_indicators,
    industry_neutralize,
    market_cap_neutralize,
    double_neutralize,
    assert_no_label_leakage,
)
from model_manifest import load_manifest, verify_manifest  # noqa: E402
from load_data import attach_adj_close  # noqa: E402  (推理侧与训练侧共用复权口径)


def get_latest_trade_date() -> str:
    conn = sqlite3.connect(str(DB_PATH))
    cursor = conn.execute(
        "SELECT MAX(trade_date) FROM signal_quote WHERE trade_date <= date('now')"
    )
    row = cursor.fetchone()
    conn.close()
    if row and row[0]:
        return row[0]
    return datetime.now().strftime("%Y-%m-%d")


def load_selected_features() -> list[str]:
    feat_path = MODEL_DIR / "selected_features_training_data_fund.json"
    if feat_path.exists():
        with open(feat_path, encoding="utf-8") as f:
            return json.load(f)["features"]
    return []


def load_ensemble_config() -> dict:
    """加载集成配置：权重来源于 CV IC"""
    # LGB 10d超额 CV IC 0.288, XGB 10d超额 CV IC ~0.20
    # 归一化权重
    return {
        "lgb": 0.60,
        "xgb": 0.40,
    }


def load_models():
    """按清单加载两模型（2026-11-23 体检：sha256+特征列绑定，防模型被悄悄替换）

    - 清单存在：校验 sha256，不一致直接退出；按清单里的文件加载
    - 清单不存在：legacy mtime 模式（旧行为），但打印显著警告
    返回 (models, weights, manifest)
    """
    weights = load_ensemble_config()
    manifest = load_manifest(MODEL_DIR)

    if manifest is not None:
        ok, msg, _ = verify_manifest(MODEL_DIR)
        if not ok:
            raise SystemExit(
                f"[模型清单校验失败] {msg}\n"
                f"模型文件与清单不一致，禁止用来源不明的模型做选股。\n"
                f"若是重训后的正常更新，请运行: python scripts/model_manifest.py build"
            )
        print("模型清单校验通过（sha256 + 特征列绑定）")
        models = {}
        for name in ("lgb", "xgb"):
            entry = manifest.get("models", {}).get(name)
            if not entry:
                continue
            # 【2026-11-26】清单存文件名（新）或绝对路径（旧），两种都解析到 MODEL_DIR
            mpath = Path(entry["file"])
            if not mpath.is_absolute():
                mpath = MODEL_DIR / mpath
            with open(mpath, "rb") as f:
                models[name] = pickle.load(f)
            print(f"{name.upper()} 加载(清单绑定): {mpath.name} (权重 {weights[name]})")
        if not models:
            raise FileNotFoundError("清单存在但没有任何可用模型条目，请运行 model_manifest.py build")
        return models, weights, manifest

    # legacy：无清单，按 mtime 取最新
    print("[警告] src/models 下没有 models_manifest.json —— 无法校验模型完整性，")
    print("       按 mtime 取最新文件（legacy 模式）。建议尽快运行:")
    print("       python scripts/model_manifest.py build")
    models = {}

    # LGB
    lgb_files = list(MODEL_DIR.glob("lgb_excess10d_*.pkl"))
    if lgb_files:
        latest = max(lgb_files, key=lambda f: f.stat().st_mtime)
        with open(latest, 'rb') as f:
            models['lgb'] = pickle.load(f)
        print(f"LGB 加载: {latest.name} (权重 {weights['lgb']})")

    # XGB
    xgb_files = list(MODEL_DIR.glob("xgb_excess10d_*.pkl"))
    if xgb_files:
        latest = max(xgb_files, key=lambda f: f.stat().st_mtime)
        with open(latest, 'rb') as f:
            models['xgb'] = pickle.load(f)
        print(f"XGB 加载: {latest.name} (权重 {weights['xgb']})")

    if not models:
        raise FileNotFoundError("未找到任何集成模型")

    return models, weights, None


def load_historical_data(target_date: str, lookback_days: int = 90) -> pd.DataFrame:
    target_dt = pd.to_datetime(target_date)
    start_dt = target_dt - timedelta(days=lookback_days + 10)
    start_date = start_dt.strftime("%Y-%m-%d")
    end_date = target_date
    
    conn = sqlite3.connect(str(DB_PATH))
    
    price_query = f"""
    SELECT trade_date, code, open, high, low, close, volume, amount, name
    FROM signal_quote
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    df = pd.read_sql_query(price_query, conn)
    
    factor_query = f"""
    SELECT trade_date, code, momentum_20, ma_position_20, volatility_20, amount_ratio_5_20
    FROM signal_row
    WHERE trade_date BETWEEN '{start_date}' AND '{end_date}'
    ORDER BY trade_date, code
    """
    factor_df = pd.read_sql_query(factor_query, conn)
    conn.close()
    
    if df.empty:
        return pd.DataFrame()
    
    df['trade_date'] = pd.to_datetime(df['trade_date'])
    
    if not factor_df.empty:
        factor_df['trade_date'] = pd.to_datetime(factor_df['trade_date'])
        df = df.merge(factor_df, on=['trade_date', 'code'], how='left')

    # 复权口径与训练侧一致：技术指标（mom/ma_pos/rsi/macd）必须基于 adj_close，
    # 否则除权日两侧算出不同的动量（训练用复权、推理用不复权 → 系统性偏移）。
    df = attach_adj_close(df, start_date, end_date)

    return df.sort_values(['code', 'trade_date']).reset_index(drop=True)


def load_fundamental_data(target_date: str, lookback_days: int = 90) -> pd.DataFrame:
    target_dt = pd.to_datetime(target_date)
    start_dt = target_dt - timedelta(days=lookback_days + 10)
    start_date = start_dt.strftime("%Y-%m-%d")
    end_date = target_date
    
    conn = sqlite3.connect(str(DB_PATH))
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
    return df.sort_values(['trade_date', 'code']).reset_index(drop=True)


def load_industry_data(trade_date: str) -> pd.DataFrame:
    """加载行业分类（as-of：不晚于目标日的最新快照）。

    2026-11-23 体检兜底：行业是慢变属性。若行业快照的日期全部晚于目标日
    （如用 11-23 重建的快照补跑 11-20 的选股），严格 as-of 会得到空表、
    中性化被跳过、_neutral 特征缺失导致拒绝预测。此时回退用最新快照并
    显著告警——生产路径（目标日 >= 快照日）行为不变。
    """
    conn = sqlite3.connect(str(DB_PATH))
    query = f"""
    SELECT code, industry_sw1
    FROM stock_industry
    WHERE trade_date <= '{trade_date}'
    ORDER BY trade_date DESC
    """
    df = pd.read_sql_query(query, conn)
    if df.empty:
        latest = conn.execute("SELECT MAX(trade_date) FROM stock_industry").fetchone()[0]
        if latest:
            print(f"[行业兜底] 无不晚于 {trade_date} 的行业快照，回退用最新快照 {latest}"
                  f"（行业为慢变属性；补跑历史日期属正常回退，请留意日志）")
            df = pd.read_sql_query(
                f"""
                SELECT code, industry_sw1
                FROM stock_industry
                WHERE trade_date = '{latest}'
                ORDER BY trade_date DESC
                """, conn)
    conn.close()

    if df.empty:
        return pd.DataFrame()

    return df.drop_duplicates(subset='code', keep='first')


def load_market_cap_data(target_date: str) -> pd.DataFrame:
    """取 target_date 当日（或之前最近一个交易日）的市值，用于市值中性化。

    【2026-12-03 修：「旧市值当新市值用」】原实现只认 `daily_basic`，而那张表停在
      2026-11-17（且 2,243,700 行里 89 个"代码"是日期字符串，数值与股本×收盘的秩相关只有 0.165）。
      后果：12-02 的选股做市值中性化时，`MAX(trade_date)` 永远卡在 11-17 ⇒ 拿半个月前的市值
      算当天的残差，小市值/大市值分层直接错位，而且**不会报错**。
      ⇒ 存在 `daily_basic_v2`（PIT 股本 × 不复权收盘，已核：601398≈3.24 万亿）时优先用它，
        旧表仅作后备（v2 覆盖不到的早期日期仍可退回）。
    """
    conn = sqlite3.connect(str(DB_PATH))
    tables = []
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_basic_v2'"
    ).fetchone():
        tables.append('daily_basic_v2')
    tables.append('daily_basic')
    for t in tables:
        latest = conn.execute(
            f"SELECT MAX(trade_date) FROM {t} WHERE trade_date <= '{target_date}'"
        ).fetchone()
        if not latest or not latest[0]:
            continue
        _warn_if_stale(t, latest[0], target_date)
        df = pd.read_sql_query(
            f"SELECT code, total_mv FROM {t} WHERE trade_date = '{latest[0]}'", conn
        )
        if not df.empty:
            conn.close()
            return df.drop_duplicates(subset='code', keep='first')
    conn.close()
    return pd.DataFrame()


def _warn_if_stale(table: str, latest: str, target_date: str) -> None:
    """【2026-12-11】市值口径过期必须**喊出来**。

    此前两次踩坑（`daily_basic` 停在 11-17、`daily_basic_v2` 停在 12-02）都是
    "静默退化"：选股照出名单、数字照常，只是中性化拿的是旧市值，谁也发现不了。
    日更链已挂 `market_cap` 增量步（orchestrator STEPS），这里是第二道防线：
    相隔超过 5 个自然日就在 stderr 上打 WARNING，日志与告警里一定看得见。
    """
    try:
        gap = (pd.Timestamp(target_date) - pd.Timestamp(latest)).days
    except Exception:
        return
    if gap > 5:
        print(
            f"[WARN] 市值表 {table} 最新只到 {latest}，与选股日 {target_date} 相差 {gap} 天；"
            f"市值中性化用的是旧市值，分层可能失真（查 scripts/rebuild_market_cap.py --incremental）",
            file=sys.stderr, flush=True,
        )


# compute_technical_indicators / industry_neutralize / market_cap_neutralize /
# double_neutralize 已收敛到 feature_pipeline.py（2026-11-23 体检）：
# 训练/推理唯一口径，本文件不再保留本地副本。
# 推理调用点统一传 min_history=20（保持原「不足20行跳过」行为）。


def neutralize_all_factors(target_df: pd.DataFrame, factor_cols: list[str]) -> pd.DataFrame:
    target_df = target_df.copy()
    codes = target_df['code'].values
    
    industry_df = load_industry_data(target_df['trade_date'].iloc[0].strftime("%Y-%m-%d"))
    mcap_df = load_market_cap_data(target_df['trade_date'].iloc[0].strftime("%Y-%m-%d"))
    
    if industry_df.empty or mcap_df.empty:
        print("警告: 行业或市值数据为空，跳过中性化")
        return target_df
    
    industry_series = industry_df.set_index('code')['industry_sw1'].reindex(codes)
    mcap_series = mcap_df.set_index('code')['total_mv'].reindex(codes)
    
    industry_series = industry_series.fillna(industry_series.mode().iloc[0] if not industry_series.mode().empty else '其他')
    mcap_series = mcap_series.fillna(mcap_series.median())
    
    for f in factor_cols:
        if f not in target_df.columns:
            continue
        factor = target_df.set_index('code')[f].reindex(codes)
        try:
            neutralized = double_neutralize(factor, industry_series, mcap_series)
            target_df[f'{f}_neutral'] = neutralized.values
            print(f"  {f} 双重中性化完成")
        except Exception as e:
            print(f"  {f} 中性化失败: {e}")
            target_df[f'{f}_neutral'] = factor.values
    
    return target_df


def run_daily_selection(target_date: str = None, top_n: int = 20,
                        allow_missing: bool = False,
                        dry_run: bool = False):
    print("=" * 60)
    print(f"每日选股流水线启动 - {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    print("=" * 60)
    
    if target_date is None:
        target_date = get_latest_trade_date()
    
    print(f"选股日期: {target_date}")
    
    # 1. 加载集成模型
    print("加载集成模型...")
    models, weights, manifest = load_models()
    # 权重按实际加载的模型归一（2026-11-23 体检：单模型运行时不再用残缺的 0.6/0.4）
    wsum = sum(weights.get(m, 0) for m in models)
    if wsum <= 0:
        raise SystemExit("[拒绝预测] 模型权重总和为 0，请检查 load_ensemble_config")
    weights = {m: weights[m] / wsum for m in models}
    # 特征清单以模型清单为准（绑定同一训练版本）；无清单时退回特征文件
    if manifest and manifest.get("features"):
        selected_features = list(manifest["features"])
        print(f"特征清单来源: models_manifest.json ({len(selected_features)} 个)")
    else:
        selected_features = load_selected_features()
    
    print(f"模型数: {len(models)}, 权重: {weights}")
    print(f"选中特征数: {len(selected_features)}")
    
    # 2. 加载历史数据（含基本面）
    print("加载历史数据...")
    hist_df = load_historical_data(target_date, lookback_days=90)
    fund_df = load_fundamental_data(target_date, lookback_days=90)
    
    if hist_df.empty:
        print("无历史数据")
        return pd.DataFrame()
    
    print(f"历史行情: {len(hist_df)} 行, {hist_df['code'].nunique()} 只")

    # 【1.2.5 择时闸 · 市场状态】口径统一在 scripts/market_state.py（全市场 shadow_quote，
    # 每日 4300+ 只）。阈值 48% 就是在全市场分布上定的，用 276 只候选池算同一天能差 50
    # 多个百分点（11-27 池内 40% vs 全市场 95.9%）。为什么需要这道闸：2026 留出段实测，
    # 模型在普涨/分化日有效、在缩量阴跌日负超额（低分化+低上涨占比档 −1.04%）。
    from market_state import GATE_BREADTH as _GATE_BREADTH
    from market_state import gate_action as _gate_action
    from market_state import market_state as _market_state

    _st = _market_state(target_date, DB_PATH)
    _breadth, _disp, _mkt_n, _state_date = (_st["breadth"], _st["dispersion"],
                                            _st["n"], _st["state_date"])
    if np.isfinite(_breadth):
        print(f"[市场状态] 全市场上涨家数占比 {_breadth:.1%}｜分化 {_disp:.4f}"
              f"（样本 {_mkt_n} 只，数据日 {_state_date}）")
        if str(_state_date) != str(target_date):
            print(f"[告警] 当日全市场数据缺失，闸门用的是 {_state_date} 的数据")
    else:
        print(f"[市场状态] 全市场数据不足（{_mkt_n} 只），不判定")
    if not fund_df.empty:
        print(f"基本面数据: {len(fund_df)} 行")
        hist_df = hist_df.merge(fund_df, on=['trade_date', 'code'], how='left')
    
    # 3. 计算技术指标（共享口径，min_history=20 保持原推理行为）
    print("计算技术指标...")
    feature_df = compute_technical_indicators(hist_df, min_history=20)
    
    target_df = feature_df[feature_df['trade_date'] == target_date].copy()
    
    if target_df.empty:
        print(f"目标日期 {target_date} 无数据")
        return pd.DataFrame()
    
    target_df = target_df.drop_duplicates(subset=['code'], keep='first')
    print(f"目标日期股票数: {len(target_df)}")
    
    # 4. 因子中性化
    print("因子中性化处理...")
    raw_factor_cols = [
        'momentum_20', 'ma_position_20', 'volatility_20', 'amount_ratio_5_20',
        'pe_ttm', 'pb_lf', 'ps_ttm', 'pcf_ttm',
        'roe', 'roa', 'gross_margin', 'net_margin', 'op_margin',
        'revenue_yoy', 'profit_yoy', 'dividend_yield'
    ]
    existing_factor_cols = [f for f in raw_factor_cols if f in target_df.columns]
    target_df = neutralize_all_factors(target_df, existing_factor_cols)
    
    # 合并市值数据
    print("合并市值数据...")
    mcap_df = load_market_cap_data(target_date)
    if not mcap_df.empty:
        target_df = target_df.merge(mcap_df, on='code', how='left')
        print(f"  市值数据合并完成: {target_df['total_mv'].notna().sum()} 只有值")
    else:
        print("  警告: 市值数据为空")
    
    # 5. 准备特征（2026-11-23 体检：缺失清单特征从静默忽略改为拒绝预测）
    print("准备预测特征...")
    missing = [f for f in selected_features if f not in target_df.columns]
    if missing:
        if not allow_missing:
            raise SystemExit(
                f"[拒绝预测] 缺失 {len(missing)} 个清单特征: {missing[:10]}"
                f"{'...' if len(missing) > 10 else ''}\n"
                f"用不完整的特征集预测等于给模型喂错数据。请先修复数据管道"
                f"（如基本面/市值缺失），或显式加 --allow-missing-features 降级运行。"
            )
        print(f"[降级] --allow-missing-features: 缺失 {len(missing)} 个特征被显式忽略: "
              f"{missing[:10]}...")

    available_features = [f for f in selected_features if f in target_df.columns]
    # 防前视：特征列里绝不允许混入标签列
    assert_no_label_leakage(available_features)
    X = target_df[available_features].copy()

    numeric_cols = X.select_dtypes(include=[np.number]).columns
    X[numeric_cols] = X[numeric_cols].replace([np.inf, -np.inf], np.nan).fillna(X[numeric_cols].median())

    print(f"特征数量: {len(X.columns)}, 样本数: {len(X)}")
    if missing:
        print(f"(缺失 {len(missing)} 个将被忽略)")
    
    # 6. 集成预测
    print("集成模型预测中...")
    try:
        predictions = None
        for name, model in models.items():
            w = weights[name]
            pred = model.predict(X) * w
            if predictions is None:
                predictions = pred
            else:
                predictions += pred
        print(f"  集成完成: {list(models.keys())} 权重 {weights}")
    except Exception as e:
        print(f"预测失败: {e}")
        return pd.DataFrame()
    
    # 横截面去均值【1.2.3 · 2026-11-27】
    # 模型是短期反转 + 截距漂移：11-27 池均大涨 +3.94%，预测均值 −1.75%（2/139 为正）；
    # 11-20 池均跌 −1.61%，预测均值 +2.51%（251/277 为正）。
    # 但 excess 标签的横截面均值本就应为 0，预测均值不为 0 是模型的截距偏移。
    # 去均值只平移数值、不改排名（前向台账 IC 用 Spearman，不受影响），
    # 目的是不让页面出现"全部为负"这种无法解读的展示。
    if len(predictions) >= 20:
        predictions = predictions - float(np.mean(predictions))

    # 7. 生成结果
    result = pd.DataFrame({
        'trade_date': target_date,
        'code': target_df['code'].values,
        'name': target_df['name'].values if 'name' in target_df.columns else '',
        'predicted_return': predictions,
        'close': target_df['close'].values,
    })
    
    result = result.sort_values('predicted_return', ascending=False).reset_index(drop=True)

    # 流动性闸【2026-11-27 扩样本判定结论 · 2026-11-27 修正为"预测后过滤"】
    # 研究脚本 scripts/research_expand_ic.py（2024-2025 全市场 302 万行 / 698 日）实测：
    # 全池每日前 5 只、5 日持有毛超额 +2.81%（t=4.57），
    # 加"成交额分位前 50%、剔除 688/8/4"后可交易口径只剩 +0.14%（t=0.31）、10 日 -1.03%。
    # ⇒ 模型的超额几乎全部来自买不进的低流动性票，实盘只推可交易池的票。
    #
    # ⚠️ 闸门必须在**预测之后**：第一版放在预测前，中性化基准池从 277 缩到 139，
    #    特征口径偏移，2026-11-27 的预测值整体从 +7% 翻成 -0.7%（已重跑修正）。
    #    训练侧的口径永远是全池，推理侧也必须全池算特征，只在输出层做剔除。
    LIQ_MIN_PCT = 0.5
    if 'amount' in target_df.columns and target_df['amount'].notna().sum() >= 10:
        amt_pct = target_df.set_index('code')['amount'].rank(pct=True)
        cut = result[result['code'].map(amt_pct).fillna(1.0) >= LIQ_MIN_PCT]
        if len(cut) >= 5:
            print(f"[流动性闸] 成交额分位 ≥ {LIQ_MIN_PCT:.0%}：{len(result)} → {len(cut)} 只（预测用全池算，只在输出层剔除）")
            result = cut.reset_index(drop=True)
            result['rank'] = range(1, len(result) + 1)
        else:
            print(f"[流动性闸] 可交易样本仅 {len(cut)} 只（<5），本日放开闸门（输出的票流动性偏弱，请自行判断）")
    else:
        print("[流动性闸] 缺少 amount 列或有效值不足，跳过（输出可能含低流动性票）")

    # 防追高闸【2026-12-11 · 实测结论，软闸门】
    # 用 10-29 起的决策 run 逐股分数对账（22 个交易日 / 216 笔 top10）：
    #   最高分组里「近 5 日已涨 >10%」的票，事后 5 日超额 −0.73%；同一组里涨得慢的 +1.85%。
    #   在 top10 里把这类票剔掉，日均 5 日超额 0.85% → 1.29%，触发的 10 天里 9 天更好、1 天更差。
    # ⚠️ 证据的边界（如实记）：样本只有 22 天、18 笔被剔；10 日超额基本没变化（0.81% → 0.88%）；
    #    证据来自权威引擎的分数，本闸门装在集成模型上（两者是不同的打分器，假设"别追刚暴涨的票"通用）。
    #    所以前向台账要继续盯：若连续失效，把 CHASE_MIN_LEFT 调高或关掉本闸即可，无残留。
    # 口径：近 5 日涨幅只用选股日及以前的收盘价，无未来函数；同样只在输出层剔除，不动预测。
    CHASE_MAX_5D = 0.10
    CHASE_MIN_LEFT = 5
    try:
        _h = hist_df[['code', 'trade_date', 'close']].dropna(subset=['close']).copy()
        _h['trade_date'] = pd.to_datetime(_h['trade_date'])
        # 同一 (code, trade_date) 偶有重复行（多数据源补录）——不去重会让下面按 code 取值
        # 拿到一串数而不是一个数，格式化时报 TypeError（2026-12-11 实测）
        _h = _h.drop_duplicates(subset=['code', 'trade_date'], keep='last')
        _h = _h.sort_values(['code', 'trade_date'])
        _h['ret5'] = _h.groupby('code')['close'].pct_change(5)
        _last = _h[_h['trade_date'] == pd.Timestamp(target_date)].set_index('code')['ret5']
        _last = _last[~_last.index.duplicated(keep='last')]
        chased = set(_last[_last > CHASE_MAX_5D].index)
        if chased:
            cut = result[~result['code'].isin(chased)]
            if len(cut) >= CHASE_MIN_LEFT:
                dropped = result[result['code'].isin(chased)]
                names = ', '.join(
                    f"{r['code']}({r.get('name', '')}:{float(_last.get(r['code'], float('nan'))):.0%})"
                    for _, r in dropped.head(5).iterrows())
                print(f"[防追高闸] 近5日涨幅 >{CHASE_MAX_5D:.0%} 不推：{len(result)} → {len(cut)} 只；"
                      f"剔除 {names}{'…' if len(dropped) > 5 else ''}")
                result = cut.reset_index(drop=True)
                result['rank'] = range(1, len(result) + 1)
            else:
                print(f"[防追高闸] 剔除后仅剩 {len(cut)} 只（<{CHASE_MIN_LEFT}），本日放开闸门")
        else:
            print(f"[防追高闸] 无近5日涨幅 >{CHASE_MAX_5D:.0%} 的候选，不剔除")
    except Exception as _e:
        print(f"[防追高闸] 计算失败（{type(_e).__name__}: {str(_e)[:80]}），跳过（输出未做防追高过滤）")

    if dry_run:
        print("\n[dry-run] 跳过文件与数据库写入（仅验证链路）")
        return result

    output_dir = Path("data/predictions")
    output_dir.mkdir(parents=True, exist_ok=True)
    
    output_path = output_dir / f"predictions_{target_date.replace('-', '')}.parquet"
    # 【2026-11-26】落盘不许连坐：线上没装 pyarrow 时 to_parquet 会抛 ImportError，
    #   而它排在 save_selection_record 之前 —— 一次引擎缺失就把整条选股（含入库）打断，
    #   线上 daily_selection 因此从 11-20 之后再没成功过（实测 19:07 那次：
    #   模型全跑完、277 只预测出分，就死在这行）。改为：parquet 失败退 CSV，
    #   CSV 也失败只告警，最终**照常入库**（页面读的是表，不是这两个文件）。
    try:
        result.to_parquet(output_path, index=False)
        result.to_csv(output_path.with_suffix('.csv'), index=False, encoding='utf-8')
        print(f"\n选股完成！共 {len(result)} 只股票")
        print(f"结果已保存: {output_path}")
    except Exception as e_parquet:
        print(f"[警告] parquet 落盘失败（{type(e_parquet).__name__}: {str(e_parquet)[:120]}）；改只写 CSV")
        try:
            result.to_csv(output_path.with_suffix('.csv'), index=False, encoding='utf-8')
            print(f"结果已保存（CSV）: {output_path.with_suffix('.csv')}")
        except Exception as e_csv:
            print(f"[警告] CSV 也没写成（{type(e_csv).__name__}: {str(e_csv)[:120]}）；只入库")

    
    print(f"\n前 {min(top_n, len(result))} 名推荐:")
    display_cols = ['code', 'name', 'predicted_return', 'close']
    available_cols = [c for c in display_cols if c in result.columns]
    print(result.head(top_n)[available_cols].to_string(index=False))
    
    save_selection_record(result, target_date)

    # 【1.2.5】写市场状态闸（前端 /api/pick/ensemble 读它展示；一个数只有一个来源）
    #   同时把当日状态追加进 market_gate_history.json —— 前向台账要按闸门分组对账，
    #   没有逐日历史就分不了组（历史部分由 backfill_gate_history.py 补齐）。
    gate_action = _gate_action(_breadth) if np.isfinite(_breadth) else "unknown"
    gate = {
        "date": target_date,
        "state_date": str(_state_date) if _state_date else None,
        "breadth": round(_breadth, 4) if np.isfinite(_breadth) else None,
        "dispersion": round(_disp, 4) if np.isfinite(_disp) else None,
        "threshold_breadth": _GATE_BREADTH,
        "action": gate_action,
        "suggest_position": 1.0 if gate_action == "trade" else 0.3,
        "rule": "全市场上涨家数占比 ≥ 48% 才满仓出手（阈值取自 2024-2025 中位数；"
                "2026 样本外：出手日每 5 日净超额 +1.58%，全出手 +0.87%）",
        "computed_at": datetime.now().isoformat(timespec="seconds"),
    }
    flags_dir = ROOT / "data" / "flags"
    flags_dir.mkdir(parents=True, exist_ok=True)
    (flags_dir / "market_gate.json").write_text(
        json.dumps(gate, ensure_ascii=False, indent=2), encoding="utf-8")

    hist_path = flags_dir / "market_gate_history.json"
    try:
        hist = json.loads(hist_path.read_text(encoding="utf-8")) if hist_path.exists() else {}
    except Exception:
        hist = {}
    if _state_date and np.isfinite(_breadth):
        hist[str(_state_date)] = {
            "breadth": round(_breadth, 4), "dispersion": round(_disp, 4),
            "n": _mkt_n, "action": gate_action,
        }
        hist_path.write_text(json.dumps(hist, ensure_ascii=False, indent=2, sort_keys=True),
                             encoding="utf-8")

    print(f"[市场状态] {gate_action}（上涨占比 {_breadth:.1%} / 阈值 {_GATE_BREADTH:.0%}）"
          if np.isfinite(_breadth) else "[市场状态] 数据不足，不判定")

    return result


def save_selection_record(result_df: pd.DataFrame, target_date: str):
    conn = sqlite3.connect(str(DB_PATH))
    
    conn.execute("""
        CREATE TABLE IF NOT EXISTS daily_selection (
            trade_date TEXT NOT NULL,
            code TEXT NOT NULL,
            name TEXT,
            predicted_return REAL,
            close REAL,
            rank INTEGER,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (trade_date, code)
        )
    """)
    
    for idx, row in result_df.iterrows():
        conn.execute("""
            INSERT OR REPLACE INTO daily_selection 
            (trade_date, code, name, predicted_return, close, rank, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, (
            target_date,
            str(row['code']),
            str(row.get('name', '')),
            float(row['predicted_return']),
            float(row.get('close', 0)),
            int(idx) + 1,
            datetime.now().isoformat()
        ))
    
    conn.commit()
    conn.close()
    print(f"选股记录已保存到数据库: {target_date}")


def main():
    import argparse

    parser = argparse.ArgumentParser(description="每日选股流水线（生产版·集成）")
    parser.add_argument("--date", default=None, help="选股日期 YYYY-MM-DD")
    parser.add_argument("--top_n", type=int, default=20, help="输出前 N 只")
    parser.add_argument("--allow-missing-features", action="store_true",
                        help="显式降级：缺失清单特征时忽略并继续（默认拒绝预测）")
    parser.add_argument("--dry-run", action="store_true",
                        help="只验证链路，不写预测文件、不写数据库")

    args = parser.parse_args()

    result = run_daily_selection(args.date, allow_missing=args.allow_missing_features,
                                 dry_run=args.dry_run)

    if not result.empty:
        print(f"\n前 {args.top_n} 名推荐:")
        display_cols = ['code', 'predicted_return', 'close']
        available_cols = [c for c in display_cols if c in result.columns]
        print(result.head(args.top_n)[available_cols].to_string(index=False))


if __name__ == "__main__":
    main()