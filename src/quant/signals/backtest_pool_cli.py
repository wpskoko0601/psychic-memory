# -*- coding: utf-8 -*-
"""信号层 · 池化回测（sanctioned 入口：qs.py backtest-pool）。

为什么要有它（2026-10-24 甲方拍板）
--------------------------------
    canonical 回测（canonical_backtest.run_backtest）现在只能**单票**跑
    （默认 600519）——那只证明引擎没坏，对「均线多头翻反向后、横截面池化选股
    是否变好」提供**零**信息。本模块是**唯一**的策略级验证入口：把整池历史行情
    按现有因子打分、T+1 开盘进场、完整成本结算，汇总成胜率 / 组合净值 / 夏普。

四条口径（甲方决定一，必须同时满足）
--------------------------------
    1. T+1 开盘成交：直接复用 backtest_core.backtest_over_bars（已是这口径，不动它）；
    2. 完整成本 0.202%（与终端 recSettle 一致：万2.5×2 + 过户万0.1×2 + 5bp滑点×2
       + 卖出印花税0.05%）：round_trip_fee=0.00202，slippage_model=None
       （5bp 烘焙进 flat 费率；slippage.validate 拦未标定 bps>0，故不能传 SlippageModel）；
    3. design / holdout 分段 + holdout 一次性消费：走 holdout_guard，取数前先过闸门；
       purpose=holdout 时整段运行记一笔 usage（第1次=终审，之后=观察）；
    4. 幸存者偏差标注：标注回测标的池是「指数当前成分」视角（不含历史退市/调出标的）。

不碰红线
--------
    · 不复活 deprecated 的 backtest_core.run_backtest 外壳（只复用其三个纯工具函数）；
    · 不重写主库 signal_backtest_* 表 —— 落干净新表 pool_backtest_*。

新旧方向对比（甲方拍板「那才是方向统一是否有效的判决」）
------------------------------------------------------
    同一 holdout 段跑两次：
        · 新方向（new）：当前登记方向（已反向，三 active 因子 higher_is_better=False）；
        · 旧方向（old）：把三个 active 因子 higher_is_better 取反（旧动量口径）。
    两次共用同一份行情、同一 top_n/hold_days/成本，唯一变量是因子方向
    （enable_flip 都传 False，回归因子登记默认方向，隔离出「方向」这一个决策）。
    硬约束①：momentum_12_1 等 weight=0 的影子因子不翻（已消费数据上反符号=方向挖掘）。
"""

from __future__ import annotations

import dataclasses
import os
import dataclasses
import hashlib
import json
import os
import sqlite3
import sys
from typing import Dict, List, Optional, Sequence, Tuple

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import signal_env
import factor_lib as fl
import universe as uni
import quote_source as qs
import backtest_core as bt
import adjust_store as astore
import backtest_bench as bench
from quant import metrics as mt
from quant.core import holdout_guard as hg
from quant.core import metrics_check as mcheck

signal_env.ensure_paths()
import signal_store as store   # 复用连接/落库小工具

LINE = "-" * 78

# 完整成本 0.202%（与终端 recSettle 一致）。5bp 滑点烘焙进 flat 费率，
# 定性为「未标定的保守估计」，不进 param_guard 的 slippage_model。
ROUND_TRIP_FEE = 0.00202

# 当前策略（方向统一后的反向口径）下，进打分集、权重>0 的因子——旧方向对比时只翻这些。
# 硬约束①：momentum_12_1 等 weight=0 的影子因子不翻（在已消费数据上反符号=方向挖掘）。
ACTIVE_FACTOR_NAMES = ("momentum_20", "ma_position_20", "volatility_20")


# ---------------------------------------------------------------------------
# 因子方向构造
# ---------------------------------------------------------------------------
def specs_for(direction: str) -> List[fl.FactorSpec]:
    """构造某方向的因子集。

    direction='new' → 当前登记方向（已反向）；
    direction='old' → 把三个 active 因子 higher_is_better 取反（旧动量口径）。
    """
    specs = list(fl.all_factors())
    if direction == "old":
        out: List[fl.FactorSpec] = []
        for s in specs:
            if s.name in ACTIVE_FACTOR_NAMES:
                out.append(dataclasses.replace(s, higher_is_better=not s.higher_is_better))
            else:
                out.append(s)
        return out
    return specs


# ---------------------------------------------------------------------------
# 标的池 / 区间解析（复用 run_backtest 的成熟路径）
# ---------------------------------------------------------------------------
HS300_CSV = os.path.join(str(signal_env.PROJECT_ROOT), "data", "hs300_components.csv")


def load_hs300_csv() -> Tuple[List[str], Dict[str, str]]:
    """读 data/hs300_components.csv（跨仓唯一真源，300只当前成分）。"""
    import csv
    codes: List[str] = []
    names: Dict[str, str] = {}
    try:
        with open(HS300_CSV, encoding="utf-8-sig", newline="") as fh:
            for row in csv.DictReader(fh):
                c = str(row.get("code") or "").strip()
                if not c:
                    continue
                codes.append(c)
                names[c] = str(row.get("name") or "").strip()
    except OSError:
        pass
    return codes, names


def resolve_universe(cfg, pool) -> Tuple:
    """解析标的池。

    pool=None / 'hs300' → 读 data/hs300_components.csv（跨仓唯一真源，默认）；
    pool='custom'      → 用配置里的自定义池；
    pool='600519,...'  → 逗号分隔的临时池。
    """
    marker = str(pool or "").strip().lower()
    if pool is None or marker in ("hs300", "hs-300", "csi300", "csi-300", "000300"):
        codes, names = load_hs300_csv()
        if not codes:
            raise ValueError("hs300 成分文件读取失败（%s），无法池化回测。" % HS300_CSV)
        uni_obj = uni.Universe(codes, names,
                               "hs300(file:data/hs300_components.csv)", True,
                               "沪深300当前成分（跨仓唯一真源）")
        uni_obj, uf = uni.filter_universe(uni_obj, code_only=True)
        return uni_obj, uf, "hs300"
    codes_cfg = signal_env.pool_codes(cfg, None if marker == "custom" else pool)
    mode = "custom" if marker == "custom" else str(signal_env.cget(cfg, "信号.标的池来源", "custom"))
    uni_obj = uni.resolve_universe(mode, codes_cfg)
    uni_obj, uf = uni.filter_universe(uni_obj, code_only=True)
    return uni_obj, uf, mode


def resolve_dates(conn: sqlite3.Connection, start: Optional[str], end: Optional[str],
                  purpose: str) -> Tuple[str, str]:
    """解析区间端点为真实交易日期。

    purpose=design  → 右端默认设计段终点（绝不偷偷滑进 holdout）；
    purpose=holdout → 右端默认最新开市日。
    """
    if end:
        end_day = str(end)
    elif purpose == hg.PURPOSE_HOLDOUT:
        days = bt.trading_days_between(conn, "1990-01-01", "2099-12-31")
        end_day = days[-1] if days else hg.HOLDOUT_START
    else:
        end_day = hg.DESIGN_END
    if start:
        start_day = str(start)
    else:
        days = bt.trading_days_between(conn, "1990-01-01", end_day)
        start_day = days[-121] if len(days) > 121 else (days[0] if days else end_day)
    return start_day, end_day


# ---------------------------------------------------------------------------
# 落库（新表，幂等）
# ---------------------------------------------------------------------------
def init_pool_schema(conn: sqlite3.Connection) -> None:
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS pool_backtest_run (
        run_id          TEXT PRIMARY KEY,
        direction       TEXT NOT NULL,
        start_date      TEXT NOT NULL,
        end_date        TEXT NOT NULL,
        purpose         TEXT NOT NULL,
        holdout_used    INTEGER NOT NULL DEFAULT 0,
        holdout_verdict TEXT,
        round_trip_fee  REAL NOT NULL,
        top_n           INTEGER NOT NULL,
        hold_days       INTEGER NOT NULL,
        pool_source     TEXT,
        pool_size       INTEGER,
        source_order    TEXT,
        sample_count    INTEGER,
        win_count       INTEGER,
        win_rate        REAL,
        avg_return      REAL,
        median_return   REAL,
        best_return     REAL, best_code TEXT, best_date TEXT,
        worst_return    REAL, worst_code TEXT, worst_date TEXT,
        pending_count   INTEGER,
        win_count_net   INTEGER, win_rate_net REAL,
        avg_return_net  REAL, median_return_net REAL,
        annual_return   REAL, sharpe REAL, turnover_total REAL, turnover_annual REAL,
        total_return    REAL, max_drawdown REAL, win_rate_daily REAL, n_days INTEGER,
        fingerprint     TEXT, survivor_note TEXT,
        created_at      TEXT
    );
    CREATE TABLE IF NOT EXISTS pool_backtest_pick (
        run_id      TEXT NOT NULL,
        trade_date  TEXT NOT NULL, code TEXT NOT NULL, name TEXT,
        close REAL, buy_price REAL, hold_close REAL, hold_date TEXT,
        return_pct REAL, return_pct_net REAL, hit INTEGER, hit_net INTEGER,
        note TEXT,
        PRIMARY KEY (run_id, trade_date, code)
    );
    CREATE TABLE IF NOT EXISTS pool_backtest_daily (
        run_id      TEXT NOT NULL,
        trade_date  TEXT NOT NULL, equity REAL, position_value REAL,
        weight REAL, daily_return REAL, holding_count INTEGER, note TEXT,
        PRIMARY KEY (run_id, trade_date)
    );
    """)
    # 老表补列（幂等）：SQLite 不支持 ADD COLUMN IF NOT EXISTS，先查 PRAGMA 再加。
    # 复算结论落库 —— 没有它就查不回「这批数字当时复算过没有、过没过」。
    # 基准列（2026-10-24）：同期沪深300 + 超额 —— 甲方定调「没有基准就只是摆数字」。
    for col, decl in (("metrics_check_ok", "INTEGER"),
                      ("metrics_check_detail", "TEXT"),
                      ("metrics_check_fail", "INTEGER"),
                      ("bench_code", "TEXT"),
                      ("bench_name", "TEXT"),
                      ("bench_total_return", "REAL"),
                      ("bench_annual_return", "REAL"),
                      ("bench_max_drawdown", "REAL"),
                      ("bench_sharpe", "REAL"),
                      ("bench_win_rate_daily", "REAL"),
                      ("excess_total_return", "REAL"),
                      ("bench_index_return", "REAL"),
                      ("bench_note", "TEXT")):
        cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(pool_backtest_run)")]
        if col not in cols:
            conn.execute("ALTER TABLE pool_backtest_run ADD COLUMN %s %s" % (col, decl))
    conn.commit()


def _fp_of(start, end, have, top_n, hold_days, direction, order) -> str:
    payload = json.dumps(
        {"start": start, "end": end, "have": sorted(have),
         "top_n": top_n, "hold_days": hold_days, "direction": direction,
         "round_trip_fee": ROUND_TRIP_FEE, "order": order},
        ensure_ascii=False, sort_keys=True).encode("utf-8")
    return "md5:" + hashlib.md5(payload).hexdigest()


def save_run(conn, run_id, direction, start, end, purpose, holdout_used, holdout_verdict,
             top_n, hold_days, pool_source, pool_size, source_order,
             stats, mres, survivor_note, picks, dailies, check=None,
             bench=None, bench_note="") -> None:
    created_at = bt._now_iso()
    conn.execute("DELETE FROM pool_backtest_pick WHERE run_id = ?", (run_id,))
    conn.execute("DELETE FROM pool_backtest_daily WHERE run_id = ?", (run_id,))
    # ★ 用「列名 → 值」的 dict 绑定，SQL 按列名现生成。
    #   之前是手写 40 个 ? 占位符，实际只写了 39 个 → "39 values for 40 columns"，
    #   而且 --no-save 试跑完全不进这段代码，坑藏到第一次真落库才炸。
    #   列名生成 SQL 之后，列数和值数不可能再对不上（少一个字段直接 KeyError 报错）。
    row = {
        "run_id": run_id, "direction": direction, "start_date": start,
        "end_date": end, "purpose": purpose,
        "holdout_used": 1 if holdout_used else 0,
        "holdout_verdict": holdout_verdict,
        "round_trip_fee": ROUND_TRIP_FEE, "top_n": top_n, "hold_days": hold_days,
        "pool_source": pool_source, "pool_size": pool_size,
        "source_order": source_order,
        "sample_count": stats["sample_count"], "win_count": stats["win_count"],
        "win_rate": stats["win_rate"], "avg_return": stats["avg_return"],
        "median_return": stats["median_return"],
        "best_return": stats["best_return"], "best_code": stats["best_code"],
        "best_date": stats["best_date"],
        "worst_return": stats["worst_return"], "worst_code": stats["worst_code"],
        "worst_date": stats["worst_date"], "pending_count": stats["pending_count"],
        "win_count_net": stats["win_count_net"],
        "win_rate_net": stats["win_rate_net"],
        "avg_return_net": stats["avg_return_net"],
        "median_return_net": stats["median_return_net"],
        "annual_return": bt._nan_to_none(mres["annual_return"]),
        "sharpe": bt._nan_to_none(mres["sharpe"]),
        "turnover_total": bt._nan_to_none(mres["turnover_total"]),
        "turnover_annual": bt._nan_to_none(mres["turnover_annual"]),
        "total_return": bt._nan_to_none(mres["total_return"]),
        "max_drawdown": bt._nan_to_none(mres["max_drawdown"]),
        "win_rate_daily": bt._nan_to_none(mres["win_rate_daily"]),
        "n_days": int(mres["n_days"]),
        "fingerprint": _fp_of(start, end, [p["code"] for p in picks],
                              top_n, hold_days, direction, source_order),
        "survivor_note": survivor_note, "created_at": created_at,
        "metrics_check_ok": (None if not check else (1 if check.get("ok") else 0)),
        "metrics_check_fail": (None if not check else int(check.get("fail_count") or 0)),
        "metrics_check_detail": (None if not check else str(check.get("detail") or "")[:400]),
        # ★ 基准列（2026-10-24 甲方要求补齐）：同期沪深300 + 超额。
        #   没有基准时这几个列留 NULL —— 界面据此显示"基准缺失"，
        #   绝不拿别的指数或旧值顶替（那又是一套说法）。
        "bench_code": (bench or {}).get("benchCode"),
        "bench_name": (bench or {}).get("benchName"),
        "bench_total_return": bt._nan_to_none((bench or {}).get("benchTotalReturn")),
        "bench_annual_return": bt._nan_to_none((bench or {}).get("benchAnnualReturn")),
        "bench_max_drawdown": bt._nan_to_none((bench or {}).get("benchMaxDrawdown")),
        "bench_sharpe": bt._nan_to_none((bench or {}).get("benchSharpe")),
        "bench_win_rate_daily": bt._nan_to_none((bench or {}).get("benchWinRateDaily")),
        "excess_total_return": bt._nan_to_none((bench or {}).get("excessTotalReturn")),
        # 裸指数涨幅（首日开盘买入、末日收盘卖出）—— 读者看到的"沪深300 这段涨多少"，
        # 与同口径基准（乘仓位曲线）是两回事，两个都得给。
        "bench_index_return": bt._nan_to_none((bench or {}).get("benchIndexReturn")),
        "bench_note": (bench_note or (bench or {}).get("note") or "")[:400],
    }
    cols = list(row.keys())
    sql = ("INSERT OR REPLACE INTO pool_backtest_run (%s) VALUES (%s)"
           % (", ".join(cols), ", ".join(":" + c for c in cols)))
    conn.execute(sql, row)
    for p in picks:
        conn.execute(
            """INSERT OR REPLACE INTO pool_backtest_pick (
                run_id, trade_date, code, name, close, buy_price, hold_close, hold_date,
                return_pct, return_pct_net, hit, hit_net, note)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (run_id, str(p["trade_date"]), str(p["code"]), p.get("name"),
             p.get("close"), p.get("buy_price"), p.get("hold_close"), p.get("hold_date"),
             p.get("return_pct"), p.get("return_pct_net"), p.get("hit"), p.get("hit_net"),
             p.get("note")))
    for d in dailies:
        conn.execute(
            """INSERT OR REPLACE INTO pool_backtest_daily (
                run_id, trade_date, equity, position_value, weight, daily_return,
                holding_count, note)
            VALUES (?,?,?,?,?,?,?,?)""",
            (run_id, str(d["trade_date"]), d.get("equity"), d.get("position_value"),
             d.get("weight"), d.get("daily_return"), d.get("holding_count"), d.get("note")))
    conn.commit()


# ---------------------------------------------------------------------------
# 单次（单方向）回测
# ---------------------------------------------------------------------------
def run_one_direction(conn, bars, have, source_label, source_order, start, end,
                      top_n, hold_days, direction, survivor_note,
                      adj_map=None) -> Dict:
    """对单一方向跑一遍池化回测，返回 {stats, mres, picks, dailies}。"""
    days = bt.trading_days_between(conn, start, end)
    specs = specs_for(direction)
    params_map = {s.name: fl.resolve_params(s, signal_env.load_cfg(),
                                            signal_env.cget_float) for s in specs}
    picks = bt.backtest_over_bars(
        days, bars, specs, params_map, top_n, hold_days, source_label,
        index_bars=None, round_trip_fee=ROUND_TRIP_FEE, slippage_model=None,
        enable_flip=False, adj_map=adj_map)
    stats = bt.summarize_picks(picks)
    dailies = bt.build_portfolio_daily(days, bars, picks, top_n, hold_days,
                                       round_trip_fee=ROUND_TRIP_FEE)
    mres = mt.compute_all([d["daily_return"] for d in dailies],
                          [d["weight"] for d in dailies])
    # ★ 输出端独立复算（和 canonical 一样是**强制**的，没有开关能跳过）：
    #   指标公式只在 src/quant/metrics.py 定义一次，但「同一个实现自己算自己」
    #   证明不了没写错——scripts/verify_metrics.py 是零项目 import 的纯 math 重写，
    #   用它把九项指标重算一遍逐项比容差。复算不过 = 这个 run 的数字不可信。
    check = mcheck.verify_series([d["daily_return"] for d in dailies],
                                 [d["weight"] for d in dailies],
                                 mres, label="pool-%s" % direction)
    return {"stats": stats, "mres": mres, "picks": picks, "dailies": dailies,
            "survivor_note": survivor_note, "check": check}


def survivor_note(conn, uni_obj, have) -> str:
    """口径④：幸存者偏差标注。读 signal_quote 当前成分池对比。"""
    try:
        row = conn.execute("SELECT COUNT(DISTINCT code) FROM signal_quote").fetchone()
        cur = int(row[0]) if row else 0
    except sqlite3.OperationalError:
        cur = -1
    if cur < 0:
        return ("幸存者偏差标注：回测标的池来自「%s」（%d只），属指数当前成分视角，"
                "不含历史退市/调出标的；signal_quote 暂无快照，无法比对当前成分。"
                % (uni_obj.source, len(have)))
    return ("幸存者偏差标注：回测标的池来自「%s」（%d只），属指数当前成分视角，"
            "不含历史退市/调出标的；signal_quote 当前成分 %d 只，本次实际覆盖 %d 只。"
            % (uni_obj.source, len(have), cur, len(have)))


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def run_pool(args) -> Dict[str, Dict]:
    cfg = signal_env.load_cfg()
    conn = store.connect(signal_env.resolve_db(cfg))
    init_pool_schema(conn)
    try:
        purpose = str(getattr(args, "purpose", None) or hg.PURPOSE_HOLDOUT).strip().lower()
        start, end = resolve_dates(conn, getattr(args, "start", None),
                                   getattr(args, "end", None), purpose)

        # ★ 红线③第1步：取数前先过闸门。design 路径越界会直接抛 HoldoutAccessError。
        hg.check_range(purpose, start, end)
        crossed = (purpose == hg.PURPOSE_HOLDOUT) and (end > hg.DESIGN_END)

        # ★ 红线③第1.5步（2026-10-26 巡检 #9）：持票取数。
        #   闸门只管"设计路径别越界"，管不了"留出段被翻来覆去看"。这里开票：
        #   区间已被消费过 → HoldoutConsumedError，取数一次都没发生。
        #   票在 finally 里关闭 ⇒ 本轮跑完，这段留出数据就作废了。
        #   **--no-save 试运行照样烧票**：0.2.0 的漏洞正是"试运行不记账"——
        #   看都看了，不能因为没落库就说没看过。
        holdout_ticket = None
        if crossed:
            holdout_ticket = hg.open_ticket(
                start, end, caller="backtest_pool_cli.run_pool",
                note="池化回测 %s，区间 %s~%s" % (purpose, start, end))

        top_n = int(getattr(args, "top_n", None) or
                    signal_env.cget_int(cfg, "信号.候选数量", bt.DEFAULT_TOP_N))
        hold_days = int(getattr(args, "hold_days", None) or
                       signal_env.cget_int(cfg, "信号.回测持有交易日", bt.DEFAULT_HOLD_DAYS))
        if hold_days < 1:
            raise ValueError("持有期必须 >= 1 个交易日")

        # 标的池解析 + 准入过滤（代码类）
        uni_obj, uf, mode = resolve_universe(cfg, getattr(args, "pool", None))
        codes = uni_obj.codes
        if not codes:
            raise ValueError("标的池是空的（准入过滤后一只不剩）")
        order = qs.parse_source_order(
            signal_env.cget(cfg, "信号.行情源优先级", ""))

        # 1) 取全区间历史日线（真实源）
        bars, sources_by_code, failures = bt.fetch_history_bars(
            codes, start, end, uni_obj.name_of, order)
        if not bars:
            raise RuntimeError(
                "历史行情一个标的都没取到（%s）。本机东方财富接口被掐属已知，"
                "新浪/腾讯可用；若也失败请先查网络。" % "、".join(failures[:5]))
        have = sorted(bars.keys())

        # 高价过滤 · 第二段（按区间内第一根 K 线收盘价判，不泄未来信息）
        first_close: Dict[str, float] = {}
        first_name: Dict[str, str] = {}
        for c, lst in bars.items():
            for b in (lst or []):
                try:
                    first_close[c] = float(b.close)
                except (TypeError, ValueError):
                    pass
                first_name[c] = str(getattr(b, "name", "") or "")
                break
        uni_obj, uf = uni.filter_universe(
            uni_obj, price_of=lambda c: first_close.get(c),
            name_of=lambda c: first_name.get(c), out=uf)
        keep = set(uni_obj.codes)
        if uf.total():
            bars = {c: b for c, b in bars.items() if c in keep}
            have = sorted(bars.keys())
        if not have:
            raise ValueError("高价过滤后标的和为 0，无法回测")
        source_label = qs.combine_source_label(sources_by_code)

        note = ""
        if uf.total():
            note = uf.note() + "（高价按区间首日收盘价判）"
        if failures:
            note = (note + "；" if note else "") + "部分标的取数失败（%d/%d）：%s" % (
                len(failures), len(codes), "、".join(failures[:5]))

        snote = survivor_note(conn, uni_obj, have)

        # 因子窗口复权（2026-10-27）：与实盘/短样本回测同一个 build_rows 入口。
        try:
            adj_map = astore.load_adj_factors_for(conn, have)
        except Exception:
            adj_map = {}
        adj_note = ("因子复权：adj_factor 覆盖 %d/%d 只（缺失按 1.0；成交价/收益仍不复权）"
                    % (len(adj_map), len(have)))
        if not adj_map:
            adj_note = ("因子复权：adj_factor 未就位（覆盖 0/%d），因子窗口仍是不复权价"
                        % len(have))
        note = (note + "；" if note else "") + adj_note

        # ★ 基准（2026-10-24 甲方要求补齐）：同期沪深300。
        #   没有基准，组合总收益 +2.24% 本身不能下结论 —— 同期沪深300 涨 15%
        #   就是跑输 13 个点，跌 10% 才看得过去。取不到就如实报缺失，不顶替。
        bench_bars = bench.fetch_bench_bars(start, end)
        if not bench_bars:
            bench_note = ("基准缺失：沪深300 日线取不到（%s）—— 只报组合绝对数，不给超额"
                          % bench.BENCH_CODE)
        else:
            bench_note = ""

        direction_arg = str(getattr(args, "direction", None) or "both").strip().lower()
        directions = (["new", "old"] if direction_arg in ("both", "")
                      else [direction_arg])
        save = not bool(getattr(args, "no_save", False))

        results: Dict[str, Dict] = {}
        holdout_verdict = None
        # ★ 红线③第2步（#9 起改法）：不再"看心情记一笔"，而是**持票即记账**。
        #   票据在开票时已经确定这段留出数据被消费了；这里把账本行挂到票上，
        #   让"哪张票烧掉了哪段区间"能对上。--no-save 也记（试运行也烧票）。
        if crossed:
            try:
                rec = hg.record_usage(
                    "pool-%s" % purpose, start, end,
                    caller="backtest_pool_cli.run_pool",
                    note="池化回测·方向对比（new vs old），区间 %s~%s（%s）"
                         % (start, end, "落库" if save else "试运行·未落库"),
                    ticket=holdout_ticket)
                holdout_verdict = rec["verdict"]
            except Exception as exc:        # 账本故障 ≠ 数据异常（红线5）
                holdout_verdict = "record_failed:%s" % type(exc).__name__

        for direction in directions:
            res = run_one_direction(conn, bars, have, source_label,
                                    ",".join(s.split(":")[0] for s in order),
                                    start, end, top_n, hold_days, direction, snote,
                                    adj_map=adj_map)
            # ★ 基准对比（与组合同口径：基准乘同一条仓位曲线 w_t，资金占用一致）
            bres = bench.compare_benchmark(res["dailies"], bench_bars)
            res["bench"] = bres
            results[direction] = res
            if save:
                rid = "pool-%s-%s-%s" % (
                    direction, start.replace("-", ""), end.replace("-", ""))
                save_run(conn, rid, direction, start, end, purpose, crossed,
                         holdout_verdict, top_n, hold_days, uni_obj.source, len(have),
                         ",".join(s.split(":")[0] for s in order),
                         res["stats"], res["mres"], snote,
                         res["picks"], res["dailies"], res.get("check"),
                         bres, bench_note)
        return {"purpose": purpose, "start": start, "end": end, "top_n": top_n,
                "hold_days": hold_days, "pool_source": uni_obj.source,
                "pool_size": len(have), "source_label": source_label,
                "note": note, "survivor_note": snote, "crossed": crossed,
                "holdout_verdict": holdout_verdict, "results": results,
                "bench_note": bench_note, "bench_bars": len(bench_bars),
                "failures": failures, "holdout_ticket": holdout_ticket}
    finally:
        conn.close()
        # ★ #9：跑完就关票 —— 区间即刻作废。无论成功失败都关（异常也关），
        #   否则一次崩溃会留下永久敞开的票，等于区间可以被无限次读。
        if holdout_ticket:
            try:
                hg.close_ticket(holdout_ticket,
                                note="池化回测结束，区间作废（%s~%s）" % (start, end))
            except Exception:           # noqa: BLE001
                pass


# ---------------------------------------------------------------------------
# 打印 / 对比
# ---------------------------------------------------------------------------
def _fmt(v, fmt="%.2f", scale=1.0) -> str:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return "-"
    if f != f or f in (float("inf"), float("-inf")):
        return "-"
    return fmt % (f * scale)


def _print_comparison(summary: Dict) -> None:
    print(LINE)
    print("样本外观察（池化组合口径）· 方向对比")
    print(LINE)
    print("区间       : %s ~ %s" % (summary["start"], summary["end"]))
    print("用途/越界  : %s%s" % (summary["purpose"],
                                  "（已使用 holdout 段）" if summary["crossed"] else ""))
    if summary.get("holdout_verdict"):
        print("holdout账 : %s" % summary["holdout_verdict"])
    print("标的池     : %s（%d只）" % (summary["pool_source"], summary["pool_size"]))
    print("行情源     : %s" % summary["source_label"])
    print("参数       : top%d / 持有%d交易日 / 成本 %.3f%%（T+1开盘，recSettle口径）"
          % (summary["top_n"], summary["hold_days"], ROUND_TRIP_FEE * 100.0))
    print(summary["survivor_note"])
    if summary["note"]:
        print("取数备注   : %s" % summary["note"])
    print(LINE)

    results = summary["results"]
    new = results.get("new", {})
    old = results.get("old", {})

    # ★ 头牌（甲方 2026-10-24 拍板）：组合口径回答「这策略到底赚不赚钱」。
    #   逐笔口径天然骗人 —— 旧方向逐笔也许照样「55% 胜率、单笔 +0.3%」听着还行，
    #   但组合实盘 −7.54%、回撤 −32.8%。胜率不含尾部、不含资金占用、不含复利，
    #   这正是"看着准、实际亏"的根。所以组合指标是主，逐笔是脚注。
    def _m(r, key):
        return ((r or {}).get("mres") or {}).get(key)

    print("【头牌 · 组合口径】新方向（当前口径 · 反向）")
    print("  组合总收益   %s（成本已扣 %.3f%%）"
          % (_fmt(_m(new, "total_return"), "%.2f%%", 100.0), ROUND_TRIP_FEE * 100.0))
    print("  年化         %s" % _fmt(_m(new, "annual_return"), "%.2f%%", 100.0))
    print("  最大回撤     %s" % _fmt(_m(new, "max_drawdown"), "%.2f%%", 100.0))
    print("  夏普         %s" % _fmt(_m(new, "sharpe"), "%.2f"))

    # —— 对照 ——
    bnew = (new.get("bench") or {})
    print("  —— 对照 ——")
    if bnew.get("ok"):
        print("  同期%s  %s" % (bnew.get("benchName") or "沪深300",
                                 _fmt(bnew.get("benchIndexReturn"), "%.2f%%", 100.0)))
        ex = bnew.get("excessTotalReturn")
        print("  超额收益     %s%s" % (
            _fmt(ex, "%.2f%%", 100.0),
            "" if ex is None else ("（组合 − 同期基准）" +
                                   ("　跑赢" if ex >= 0 else "　跑输"))))
    else:
        print("  同期沪深300  —— 基准缺失：%s" % (bnew.get("note") or summary.get("bench_note") or "未知"))
        print("  超额收益     —— 无基准不给超额（没有基准时只报组合绝对数）")
    print(LINE)

    # 旧方向对照（同一段、同一口径），说明"新旧差多少"，不是头牌
    if old:
        print("【对照 · 旧方向（动量）】同一段同口径")
        print("  组合总收益   %s   最大回撤 %s   夏普 %s"
              % (_fmt(_m(old, "total_return"), "%.2f%%", 100.0),
                 _fmt(_m(old, "max_drawdown"), "%.2f%%", 100.0),
                 _fmt(_m(old, "sharpe"), "%.2f")))
        bo = (old.get("bench") or {})
        if bo.get("ok"):
            print("  同期%s  %s   超额 %s"
                  % (bo.get("benchName") or "沪深300",
                     _fmt(bo.get("benchIndexReturn"), "%.2f%%", 100.0),
                     _fmt(bo.get("excessTotalReturn"), "%.2f%%", 100.0)))
        print(LINE)

    # 逐笔：降级为脚注，明确标"非账户收益"
    def _s(r, key):
        return ((r or {}).get("stats") or {}).get(key)

    print("【脚注 · 逐笔诊断（非账户收益，不含组合回撤与资金占用）】")
    print("%-14s %14s %14s" % ("逐笔指标", "新方向(反向)", "旧方向(动量)"))
    def _row(label, key, fmt="%.2f", scale=1.0, net=False):
        nv = _s(new, key) if not net else _m(new, key)
        ov = _s(old, key) if not net else _m(old, key)
        print("%-14s %14s %14s" % (label, _fmt(nv, fmt, scale), _fmt(ov, fmt, scale)))

    _row("样本(已结算)", "sample_count", "%d")
    _row("胜率(净)", "win_rate_net", "%.2f%%", 100.0)
    _row("平均净收益", "avg_return_net", "%.2f%%")
    _row("中位净收益", "median_return_net", "%.2f%%")
    _row("最佳单笔", "best_return", "%.2f%%")
    _row("最差单笔", "worst_return", "%.2f%%")
    _row("未结算", "pending_count", "%d")
    _row("日胜率", "win_rate_daily", "%.2f%%", 100.0, net=True)
    _row("年化换手", "turnover_annual", "%.1f", net=True)
    print(LINE)

    # 独立复算（零项目 import 的纯 math 重写，逐项比容差）——不过则数字不可信
    for tag, r in (("新方向", new), ("旧方向", old)):
        ck = (r or {}).get("check") or {}
        if not ck:
            continue
        if ck.get("error"):
            print("独立复算 %s：⚠ 复核工具故障（非数据异常）：%s" % (tag, ck.get("detail")))
        elif ck.get("ok"):
            print("独立复算 %s：✅ %s" % (tag, ck.get("detail")))
        else:
            print("独立复算 %s：❌ 不通过（%d/%d 项超容差）%s"
                  % (tag, ck.get("fail_count", 0), ck.get("compared", 0),
                     "｜" + "；".join((ck.get("failed") or [])[:2])))
    print(LINE)

    # ── 判决规则（2026-10-24 在看 holdout 数据**之前**定死，之后不许改口径）─────
    # 判据三个：夏普（风险调整后收益，主判据）、组合总收益（绝对收益）、最大回撤（越小越好）。
    # 为什么不用净胜率当判据：池化策略是**组合级**决策，单笔胜率对组合收益的解释力弱，
    # 且和「胜率高但回撤大」的老策略天然冲突（design 段实测正是如此：旧方向胜率
    # 49.24% 略高于新 45.34%，但回撤 14.36% vs 5.95%、夏普 0.87 vs 1.59——
    # 只看胜率会把明显更稳的新方向判输）。故胜率只作参考展示，不进判决。
    # 判读：
    #   · 夏普新>旧 且 组合总收益新>旧 且 回撤新<旧 → 新方向全面占优
    #   · 夏普新>旧 但 组合总收益新<旧             → 新方向风险调整占优（绝对收益落后）
    #   · 夏普新<旧 但 组合总收益新>旧             → 旧方向风险调整占优（绝对收益领先）
    #   · 夏普新<旧 且 组合总收益新<旧 且 回撤新>旧 → 旧方向全面占优
    #   · 其余（指标背离）                         → 指标背离，需人工研判
    if new and old:
        n_tr = new["mres"].get("total_return")
        o_tr = old["mres"].get("total_return")
        n_sh = new["mres"].get("sharpe")
        o_sh = old["mres"].get("sharpe")
        n_dd = new["mres"].get("max_drawdown")
        o_dd = old["mres"].get("max_drawdown")
        n_wr = new["stats"].get("win_rate_net")
        o_wr = old["stats"].get("win_rate_net")
        have = (n_tr is not None and o_tr is not None
                and n_sh is not None and o_sh is not None)
        # ★ 复算不过 = 数字不可信 → 不出判决（照 canonical 的规矩：不过就不过，
        #   不能拿一组没验过的数字下结论）。工具故障（error）也压住判决，
        #   但要区分开——那是复核工具坏了，不是数据坏了。
        blocked = None
        for tag, r in (("新方向", new), ("旧方向", old)):
            ck = (r or {}).get("check") or {}
            if ck.get("error"):
                blocked = "独立复算工具故障（%s），判决暂不出具" % tag
                break
            if not ck.get("ok"):
                blocked = "独立复算不通过（%s），判决暂不出具" % tag
                break
        if blocked:
            print("判决：%s" % blocked)
        elif have:
            sh_new = n_sh > o_sh
            tr_new = n_tr > o_tr
            dd_new = (n_dd is not None and o_dd is not None
                      and n_dd < o_dd)
            print("判决（同一段，主判据=夏普；规则在看 holdout 前定死）：")
            print("  · 夏普      ：新 %.2f vs 旧 %.2f" % (n_sh, o_sh))
            print("  · 组合总收益：新 %.2f%% vs 旧 %.2f%%" % (n_tr * 100.0, o_tr * 100.0))
            if n_dd is not None and o_dd is not None:
                print("  · 最大回撤  ：新 %.2f%% vs 旧 %.2f%%" % (n_dd * 100.0, o_dd * 100.0))
            if n_wr is not None and o_wr is not None:
                print("  · 净胜率(参考)：新 %.2f%% vs 旧 %.2f%%"
                      % (n_wr * 100.0, o_wr * 100.0))
            if sh_new and tr_new and dd_new:
                verdict = "新方向(反向)全面占优 ✅"
            elif sh_new and not tr_new:
                verdict = "新方向风险调整占优（夏普/回撤胜，绝对收益落后）⚠"
            elif (not sh_new) and tr_new:
                verdict = "旧方向风险调整占优（绝对收益领先，夏普/回撤落后）⚠"
            elif (not sh_new) and (not tr_new) and (not dd_new):
                verdict = "旧方向(动量)全面占优"
            else:
                verdict = "指标背离，需人工研判"
            print("  → %s" % verdict)
        else:
            print("判决：夏普/组合总收益指标缺失，无法自动判决。")
    print(LINE)


# ---------------------------------------------------------------------------
# CLI 入口
# ---------------------------------------------------------------------------
def cmd_backtest_pool(args) -> int:
    try:
        summary = run_pool(args)
    except (hg.HoldoutAccessError, ValueError, RuntimeError) as exc:
        print("[池化回测] %s" % exc)
        return 2
    if bool(getattr(args, "json", False)):
        import json as _json
        print(_json.dumps(summary, ensure_ascii=False, indent=2, default=str))
        return 0
    _print_comparison(summary)
    return 0


def cmd_pool_selfcheck(args=None) -> int:
    """qs.py pool-selfcheck —— 跑池化回测入口自检（同 verify_pool_backtest.py）。"""
    from verify_pool_backtest import main as vp_main
    run_dir = getattr(args, "run_dir", None) if args is not None else None
    argv = ["--run-dir", run_dir] if run_dir else []
    return vp_main(argv)
