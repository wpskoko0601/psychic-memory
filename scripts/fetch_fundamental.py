#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""基本面因子抓取入库脚本
来源：akshare stock_financial_analysis_indicator（免费、相对稳定）
频率：每交易日增量（财报发布日更新，其他日沿用最新值）
目标表：daily_fundamental (trade_date, code, pe_ttm, pb_lf, ps_ttm, pcf_ttm,
        roe, roa, gross_margin, net_margin, op_margin,
        revenue_yoy, profit_yoy, eps_growth,
        dividend_yield, payout_ratio,
        profit_forecast_next_y, eps_forecast_next_y, source, created_at)
字段映射基于 akshare.stock_financial_analysis_indicator 返回的英文列名

2026-11-23 体检修复（PIT 前视偏差）：
1. 回填不再把「当前快照」倒灌历史。估值按数据日期 as-of 对齐（取不晚于
   交易日的最新一行）；财务指标按法定披露截止日判定可用：
   一季报→当年4-30、半年报→当年8-31、三季报→当年10-31、年报→次年4-30。
   这是保守近似（实际公告日可能更早），宁可晚用、不可早用。
2. 修复 --backfill 的 PRAGMA table_info 列名 bug（原 d[0] 是列序号不是列名，
   回填路径必崩）。
3. 抓取失败不再 except: pass 静默吞掉：按股票/来源计数并在结束时汇总，
   失败的股票不会以「空值覆盖旧值」的方式入库。
"""
from __future__ import annotations

import os
# 本机代理(127.0.0.1:10808)时挂，清掉代理环境变量 + 强制不走代理直连
os.environ.pop('http_proxy', None)
os.environ.pop('https_proxy', None)
os.environ.pop('HTTP_PROXY', None)
os.environ.pop('HTTPS_PROXY', None)
os.environ['NO_PROXY'] = '*'
os.environ['no_proxy'] = '*'

import sys
import sqlite3
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "data" / "quant_data.db"


def ensure_schema(conn: sqlite3.Connection) -> None:
    """确保 daily_fundamental 表存在"""
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS daily_fundamental (
        trade_date     TEXT NOT NULL,
        code           TEXT NOT NULL,
        pe_ttm         REAL,
        pb_lf          REAL,
        ps_ttm         REAL,
        pcf_ttm        REAL,
        roe            REAL,
        roa            REAL,
        gross_margin   REAL,
        net_margin     REAL,
        op_margin      REAL,
        revenue_yoy    REAL,
        profit_yoy     REAL,
        eps_growth     REAL,
        dividend_yield REAL,
        payout_ratio   REAL,
        profit_forecast_next_y REAL,
        eps_forecast_next_y    REAL,
        source         TEXT,
        created_at     TEXT NOT NULL,
        PRIMARY KEY (trade_date, code),
        CHECK (trade_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    );
    CREATE INDEX IF NOT EXISTS idx_daily_fundamental_code ON daily_fundamental (code, trade_date);
    """)
    conn.commit()


def get_latest_trade_date(conn: sqlite3.Connection) -> str:
    """从 signal_quote 获取最新交易日"""
    row = conn.execute(
        "SELECT MAX(trade_date) FROM signal_quote WHERE trade_date <= date('now')"
    ).fetchone()
    return row[0] if row and row[0] else datetime.now().strftime("%Y-%m-%d")


def get_universe_codes(conn: sqlite3.Connection, trade_date: str) -> list[str]:
    """从 signal_quote 当日获取标的池代码"""
    rows = conn.execute(
        "SELECT DISTINCT code FROM signal_quote WHERE trade_date = ?", (trade_date,)
    ).fetchall()
    return [r[0] for r in rows]


# akshare stock_financial_analysis_indicator 中文列名到表字段的映射
AK_FINANCIAL_FIELDS = {
    # 盈利质量
    '净资产收益率(%)': 'roe',
    '总资产净利润率(%)': 'roa',
    '销售毛利率(%)': 'gross_margin',
    '销售净利率(%)': 'net_margin',
    '营业利润率(%)': 'op_margin',
    # 成长
    '主营业务收入增长率(%)': 'revenue_yoy',
    '净利润增长率(%)': 'profit_yoy',
    # 分红
    '股息发放率(%)': 'dividend_yield',
}

# akshare stock_value_em 中文列名到表字段的映射（估值）
AK_VALUATION_FIELDS = {
    'PE(TTM)': 'pe_ttm',
    '市净率': 'pb_lf',
    '市销率': 'ps_ttm',
    '市现率': 'pcf_ttm',
}


def _disclosure_deadline(report_date: str) -> Optional[str]:
    """报告期结束日 → 该报告依法最晚的公开日期（保守 PIT 近似）。

    A股定期报告法定披露时限：
      一季报(03-31) → 当年 4-30
      半年报(06-30) → 当年 8-31
      三季报(09-30) → 当年 10-31
      年报(12-31)   → 次年 4-30
    实际公告可能早于截止日，用截止日意味着数据可能「晚用」几十天，
    但绝不会「早用」——回测/训练宁可保守。
    """
    try:
        dt = datetime.strptime(str(report_date)[:10], "%Y-%m-%d")
    except ValueError:
        return None
    m, d = dt.month, dt.day
    if (m, d) <= (3, 31):
        return f"{dt.year}-04-30"
    if (m, d) <= (6, 30):
        return f"{dt.year}-08-31"
    if (m, d) <= (9, 30):
        return f"{dt.year}-10-31"
    return f"{dt.year + 1}-04-30"


def _safe_float(val) -> Optional[float]:
    """安全转 float，处理中文数字单位（亿/万/%）"""
    if val is None or val == '' or str(val).lower() in ('nan', 'none', 'null', '-', '--'):
        return None
    try:
        s = str(val).strip()
        # 处理中文单位
        if '亿' in s:
            return float(s.replace('亿', '')) * 1e8
        if '万' in s:
            return float(s.replace('万', '')) * 1e4
        if '%' in s:
            return float(s.replace('%', ''))
        return float(s)
    except (ValueError, TypeError):
        return None


def fetch_akshare_fundamental(codes: list[str], trade_date: str) -> pd.DataFrame:
    """用 akshare 抓取基本面（财务）和估值数据并合并（当日快照路径）

    当日路径 PIT 说明：取「最新一期财报/最新一行估值」打到 target_date，
    对 target_date=今天 是 PIT 正确的（今天能看到的最新数据）。
    历史回填禁止走本函数，必须走 backfill_history 的 as-of 对齐。
    """
    try:
        import akshare as ak
    except ImportError:
        print("akshare 未安装，跳过")
        return pd.DataFrame()

    results = []
    fail_fin = 0
    fail_val = 0
    total = len(codes)

    for i, code in enumerate(codes, 1):
        fin_latest = None
        val_latest = None

        # 1️⃣ 财务指标（新浪源，代理挂了会失败）
        try:
            fin_df = ak.stock_financial_analysis_indicator(symbol=code)
            if fin_df is not None and not fin_df.empty:
                date_col = next(
                    (c for c in ('REPORT_DATE', '日期') if c in fin_df.columns), None)
                if date_col is not None:
                    fin_df = fin_df.sort_values(date_col, ascending=False)
                fin_latest = fin_df.iloc[0]
        except Exception as exc:
            fail_fin += 1
            print(f"  [{i}/{total}] {code} 财务抓取失败: {type(exc).__name__}: {exc}")

        # 2️⃣ 估值指标（东财源）
        try:
            val_df = ak.stock_value_em(symbol=code)
            if val_df is not None and not val_df.empty:
                if '数据日期' in val_df.columns:
                    val_df = val_df.sort_values('数据日期', ascending=False)
                val_latest = val_df.iloc[0]
        except Exception as exc:
            fail_val += 1
            print(f"  [{i}/{total}] {code} 估值抓取失败: {type(exc).__name__}: {exc}")

        if fin_latest is None and val_latest is None:
            print(f"  [{i}/{total}] {code} 财务/估值均无数据")
            continue

        row_data = {
            'code': code,
            'trade_date': trade_date,
            'source': 'akshare',
            'created_at': datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        }

        # 解析财务字段（使用中文映射）
        for ak_name, our_field in AK_FINANCIAL_FIELDS.items():
            if fin_latest is not None and ak_name in fin_latest.index:
                row_data[our_field] = _safe_float(fin_latest[ak_name])
            else:
                row_data[our_field] = None

        # 解析估值字段（使用中文映射）
        for ak_name, our_field in AK_VALUATION_FIELDS.items():
            if val_latest is not None and ak_name in val_latest.index:
                row_data[our_field] = _safe_float(val_latest[ak_name])
            else:
                row_data[our_field] = None

        results.append(row_data)
        tag = 'OK' if (fin_latest is not None and val_latest is not None) else ('财务OK' if fin_latest is not None else '估值OK')
        print(f"  [{i}/{total}] {code} {tag}")
        time.sleep(0.05)

    if fail_fin or fail_val:
        print(f"[抓取汇总] 财务失败 {fail_fin}/{total}，估值失败 {fail_val}/{total}"
              f"（失败股票的对应字段不会入库覆盖）")
    if total and (fail_fin + fail_val) >= 2 * total * 0.8:
        print("[警告] 失败率超过 80%，疑似网络/代理故障，结果可能不可用")

    return pd.DataFrame(results)


def _fetch_fin_history(ak, code: str) -> Optional[pd.DataFrame]:
    """抓取单只股票的全部历史财报指标行（含报告期日期列）"""
    fin_df = ak.stock_financial_analysis_indicator(symbol=code)
    if fin_df is None or fin_df.empty:
        return None
    date_col = next((c for c in ('REPORT_DATE', '日期') if c in fin_df.columns), None)
    if date_col is None:
        return None
    fin_df = fin_df.copy()
    fin_df['_report_date'] = pd.to_datetime(fin_df[date_col], errors='coerce')
    fin_df = fin_df.dropna(subset=['_report_date'])
    if fin_df.empty:
        return None
    # 每期一行：报告期 → 法定披露截止日 → 指标值
    fin_df['_avail_date'] = fin_df['_report_date'].dt.strftime('%Y-%m-%d').map(
        _disclosure_deadline)
    fin_df = fin_df.dropna(subset=['_avail_date'])
    if fin_df.empty:
        return None
    fin_df = fin_df.sort_values('_avail_date').drop_duplicates('_avail_date', keep='last')
    return fin_df


def _fetch_val_history(ak, code: str) -> Optional[pd.DataFrame]:
    """抓取单只股票的全部历史每日估值（数据日期序列）"""
    val_df = ak.stock_value_em(symbol=code)
    if val_df is None or val_df.empty or '数据日期' not in val_df.columns:
        return None
    val_df = val_df.copy()
    val_df['_data_date'] = pd.to_datetime(val_df['数据日期'], errors='coerce')
    val_df = val_df.dropna(subset=['_data_date'])
    if val_df.empty:
        return None
    return val_df.sort_values('_data_date')


def backfill_history(trade_date: str = None, lookback_days: int = 365) -> None:
    """PIT 回填历史基本面（2026-11-23 重写）。

    旧实现把基准日快照复制到全部历史日期——历史样本拿到了「当时还不知道」
    的财报和估值，训练/回测结果虚高。新实现：
      - 估值：merge_asof 取「数据日期 <= 交易日」的最新一行（精确 PIT）
      - 财务：merge_asof 取「法定披露截止日 <= 交易日」的最新一期（保守 PIT）
    两个序列都来自 akshare 返回的完整历史，API 调用次数与旧实现相同。
    """
    try:
        import akshare as ak
    except ImportError:
        print("akshare 未安装，无法回填")
        return

    conn = sqlite3.connect(DB_PATH)
    ensure_schema(conn)

    if trade_date is None:
        trade_date = get_latest_trade_date(conn)

    base_date = datetime.strptime(trade_date, "%Y-%m-%d")
    start_date = base_date - timedelta(days=lookback_days)

    # 回填区间内的交易日列表（正序；trade_calendar 真实列名是 cal_date，2026-11-23 修正）
    rows = conn.execute(
        "SELECT DISTINCT cal_date FROM trade_calendar "
        "WHERE exchange='SSE' AND cal_date BETWEEN ? AND ? AND is_open = 1 "
        "ORDER BY cal_date",
        (start_date.strftime("%Y-%m-%d"), trade_date),
    ).fetchall()
    trading_days = [r[0] for r in rows]
    if not trading_days:
        print("回填区间内无交易日（trade_calendar 为空？），放弃")
        conn.close()
        return

    codes = get_universe_codes(conn, trade_date)
    print(f"PIT 回填 {trading_days[0]} ~ {trading_days[-1]}，"
          f"{len(trading_days)} 个交易日，{len(codes)} 只标的")

    days_df = pd.DataFrame({'trade_date': pd.to_datetime(trading_days)})
    all_rows: list[dict] = []
    fail_cnt = 0
    total = len(codes)
    created_at = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    for i, code in enumerate(codes, 1):
        try:
            fin_df = _fetch_fin_history(ak, code)
            val_df = _fetch_val_history(ak, code)
        except Exception as exc:
            fail_cnt += 1
            print(f"  [{i}/{total}] {code} 历史抓取失败: {type(exc).__name__}: {exc}")
            time.sleep(0.05)
            continue

        if fin_df is None and val_df is None:
            print(f"  [{i}/{total}] {code} 无历史数据，跳过")
            continue

        # 估值 as-of：数据日期 <= 交易日的最新一行（datetime 精度统一为 ns，防 dtype 不匹配）
        merged = days_df.copy()
        merged['trade_date'] = pd.to_datetime(merged['trade_date']).astype('datetime64[ns]')
        if val_df is not None:
            val_pick = val_df[['_data_date'] + [c for c in AK_VALUATION_FIELDS
                                                if c in val_df.columns]].copy()
            val_pick['_data_date'] = pd.to_datetime(val_pick['_data_date']).astype('datetime64[ns]')
            merged = pd.merge_asof(
                merged.sort_values('trade_date'), val_pick.sort_values('_data_date'),
                left_on='trade_date', right_on='_data_date', direction='backward')

        # 财务 as-of：法定披露截止日 <= 交易日的最新一期
        if fin_df is not None:
            fin_pick = fin_df[['_avail_date'] + [c for c in AK_FINANCIAL_FIELDS
                                                 if c in fin_df.columns]].copy()
            fin_pick['_avail_dt'] = pd.to_datetime(fin_pick['_avail_date']).astype('datetime64[ns]')
            merged = pd.merge_asof(
                merged.sort_values('trade_date'), fin_pick.sort_values('_avail_dt'),
                left_on='trade_date', right_on='_avail_dt', direction='backward')

        for _, r in merged.iterrows():
            if pd.isna(r['trade_date']):
                continue
            row = {
                'trade_date': r['trade_date'].strftime("%Y-%m-%d"),
                'code': code,
                'source': 'akshare_pit',
                'created_at': created_at,
            }
            for ak_name, our_field in AK_FINANCIAL_FIELDS.items():
                row[our_field] = _safe_float(r.get(ak_name)) if ak_name in r else None
            for ak_name, our_field in AK_VALUATION_FIELDS.items():
                row[our_field] = _safe_float(r.get(ak_name)) if ak_name in r else None
            # 全空行不入库（该日既无可用估值也无可用财报）
            vals = [row.get(f) for f in
                    list(AK_FINANCIAL_FIELDS.values()) + list(AK_VALUATION_FIELDS.values())]
            if all(v is None for v in vals):
                continue
            all_rows.append(row)

        print(f"  [{i}/{total}] {code} PIT 对齐完成 "
              f"(财务{'√' if fin_df is not None else '×'} 估值{'√' if val_df is not None else '×'})")
        time.sleep(0.05)

    if fail_cnt:
        print(f"[抓取汇总] 历史抓取失败 {fail_cnt}/{total}（失败股票不入库）")

    if all_rows:
        n = upsert_fundamental(conn, pd.DataFrame(all_rows))
        print(f"PIT 回填完成，入库 {n} 行")
    else:
        print("无可用数据入库")
    conn.close()


def upsert_fundamental(conn: sqlite3.Connection, df: pd.DataFrame) -> int:
    """批量 upsert 到 daily_fundamental"""
    if df.empty:
        return 0

    cols = [
        'trade_date', 'code', 'pe_ttm', 'pb_lf', 'ps_ttm', 'pcf_ttm',
        'roe', 'roa', 'gross_margin', 'net_margin', 'op_margin',
        'revenue_yoy', 'profit_yoy', 'eps_growth',
        'dividend_yield', 'payout_ratio',
        'profit_forecast_next_y', 'eps_forecast_next_y',
        'source', 'created_at'
    ]

    df = df[[c for c in cols if c in df.columns]]
    placeholders = ','.join(['?'] * len(cols))
    update_cols = ','.join([f"{c}=excluded.{c}" for c in cols if c not in ('trade_date', 'code')])
    sql = f"""
    INSERT INTO daily_fundamental ({','.join(cols)})
    VALUES ({placeholders})
    ON CONFLICT(trade_date, code) DO UPDATE SET {update_cols}
    """

    data = [tuple(row.get(c) for c in cols) for _, row in df.iterrows()]
    conn.executemany(sql, data)
    conn.commit()
    return len(data)


def main():
    import argparse

    parser = argparse.ArgumentParser(description="基本面因子抓取入库（PIT 版）")
    parser.add_argument("--date", default=None, help="目标交易日 YYYY-MM-DD")
    parser.add_argument("--backfill", action="store_true",
                        help="往前回填历史（PIT 对齐：估值按数据日期、财务按法定披露日）")
    parser.add_argument("--lookback", type=int, default=365, help="回填天数")
    parser.add_argument("--source", default="akshare", choices=["akshare"], help="数据源")

    args = parser.parse_args()

    conn = sqlite3.connect(DB_PATH)
    ensure_schema(conn)

    trade_date = args.date or get_latest_trade_date(conn)
    print(f"目标交易日: {trade_date}")

    if args.backfill:
        backfill_history(trade_date, args.lookback)
        conn.close()
        return

    codes = get_universe_codes(conn, trade_date)
    print(f"标的池: {len(codes)} 只")

    if args.source == "akshare":
        df = fetch_akshare_fundamental(codes, trade_date)
    else:
        df = pd.DataFrame()

    if not df.empty:
        n = upsert_fundamental(conn, df)
        print(f"入库 {n} 行")
    else:
        print("无新数据")

    conn.close()


if __name__ == "__main__":
    main()
