# -*- coding: utf-8 -*-
"""量化系统 · 信号层回测自检

一条判据一行结果（PASS / FAIL），退出码 0 才算过。覆盖：
    B1  建表结构：signal_backtest_run / signal_backtest_pick 存在且列齐全
    B2  合成历史下回测跑通：候选数 > 0，且全部落在标的池内
    B3  as-of 纪律：喂进含未来 K 线的数据必须被 slice_as_of 拦下
    B4  收益与结算日计算正确：随机抽已结算样本重算收益、核对结算日
    B5  汇总统计正确：用 B4 的候选手算 胜率/平均/中位/最好/最差 对照
    B6  幂等与指纹：同输入同参重跑，指纹/run_id 一致，落库复用不新增
    B7  只读上游：回测落库只写 signal_backtest_*，signal_run/signal_row 零改动
    B8  未结算路径：持有期超出历史时 return_pct=None 且 note 说明原因
    B9  命令行冒烟：qs.py signal-backtest 能拉起（help/list/show），无「未实现」
    B10 汇总字段齐全：run 表里有样本/胜率/平均/中位/最好最差/未结算等统计列
    B11 组合净值曲线 + 九项指标：曲线形态正确、落库、与独立重算逐项一致（第五批）
    B12 幂等补空：老 run 只补还是 NULL 的新列，既有业务数字一字不动（第五批）
    B13 自动复核：run 收尾真的会跑独立复核；篡改报告值后能报出并写监控（第五批·批2）

说明：自检全程不联网——历史 K 线用「真实交易日历 + 本地合成走势」，
与信号层自检用离线夹具同一思路：只验证逻辑，不依赖外网。
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math as _math
import os
import random
import shutil
import sqlite3
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

import signal_env                      # noqa: E402
import factor_lib as fl                # noqa: E402
import backtest_core as bt             # noqa: E402
import signal_store as store           # noqa: E402
from quant import metrics as mt        # noqa: E402
from quant.core import metrics_check as mcheck   # noqa: E402  （B13 用）

TEST_CODES = ("600001", "600002", "600003", "600004")
TEST_NAMES = {"600001": "合成股A", "600002": "合成股B", "600003": "合成股C", "600004": "合成股D"}
DRIFTS = {"600001": 0.004, "600002": 0.0, "600003": -0.004, "600004": 0.002}
# 600004 中途停牌 5 天（成交量=0），用于覆盖可成交判定
HALT_RANGE = (90, 95)

REQUIRED_RUN_COLUMNS = {
    "run_id", "start_date", "end_date", "created_at", "backtest_version",
    "signal_version", "pool_source", "pool_size", "top_n", "hold_days",
    "source_order", "sample_count", "win_count", "win_rate", "avg_return",
    "median_return", "best_return", "best_code", "best_date", "worst_return",
    "worst_code", "worst_date", "pending_count", "fingerprint",
    "config_fingerprint", "note",
    # 统一指标模块（第五批）：等权组合口径 —— 批1 四列 + 批2 四列（九项齐全）
    "annual_return", "sharpe", "turnover_total", "turnover_annual",
    "total_return", "max_drawdown", "win_rate_daily", "n_days",
}
REQUIRED_DAILY_COLUMNS = {
    "run_id", "trade_date", "equity", "position_value", "weight",
    "daily_return", "holding_count", "note",
}
REQUIRED_PICK_COLUMNS = {"run_id", "trade_date", "code", "name", "close",
                         "buy_price", "hold_close", "hold_date", "return_pct",
                         "hit", "note"}


class Checker:
    def __init__(self):
        self.results = []

    def run(self, code, title, fn):
        try:
            ok, details = fn()
        except Exception as exc:                      # noqa: BLE001
            ok = False
            details = ["执行时抛异常：%s: %s" % (type(exc).__name__, exc)]
            import traceback
            details.append(traceback.format_exc(limit=3).strip().splitlines()[-1])
        self.results.append((code, title, ok, details))
        print("[%s] %s %s" % ("PASS" if ok else "FAIL", code, title))
        for line in details:
            print("       %s" % line)
        sys.stdout.flush()
        return ok

    def summary(self):
        passed = sum(1 for _, _, ok, _ in self.results if ok)
        failed = [(c, t) for c, t, ok, _ in self.results if not ok]
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (len(self.results), passed, len(failed)))
        for code, title in failed:
            print("  未通过：%s %s" % (code, title))
        print("=" * 72)
        return passed, failed


def synth_bars(dates, code, name):
    """确定性合成日线：走势由 (code) 决定，波动控制在 ±1.5% 内不触涨跌停。"""
    rng = random.Random(int(hashlib.sha256(("bt-synth|" + code).encode()).hexdigest()[:12], 16))
    drift = DRIFTS.get(code, 0.0)
    price = 10.0 + (int(hashlib.sha256(("bt-base|" + code).encode()).hexdigest()[:8], 16) % 500) / 100.0
    bars = []
    for i, day in enumerate(dates):
        if code == "600004" and HALT_RANGE[0] <= i < HALT_RANGE[1]:
            bars.append(fl.Bar(day, price, price, price, price, 0.0, 0.0, name))
            continue
        move = drift + (rng.random() - 0.5) * 0.03
        close = max(1.0, price * (1.0 + move))
        high = close * (1.0 + 0.008 * rng.random())
        low = close * (1.0 - 0.008 * rng.random())
        open_ = low + (high - low) * rng.random()
        vol = 1000000.0 * (0.5 + rng.random()) * 10.0
        bars.append(fl.Bar(day, round(open_, 2), round(high, 2), round(low, 2),
                           round(close, 2), round(vol, 0), round(close * vol, 0), name))
        price = bars[-1].close
    return bars


class Context:
    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.cfg = signal_env.load_cfg()
        self.specs = fl.all_factors()
        self.params_map = {s.name: fl.resolve_params(s, self.cfg, signal_env.cget_float)
                           for s in self.specs}
        self.top_n = signal_env.cget_int(self.cfg, "信号.候选数量", 5)
        self._prepare_db()
        # 交易日序列：主库真实开市日，取最近 160 个
        conn = sqlite3.connect(self.db_path)
        try:
            rows = conn.execute(
                "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
                "ORDER BY cal_date DESC LIMIT 160").fetchall()
            self.dates = sorted(str(r[0]) for r in rows)
        finally:
            conn.close()
        if len(self.dates) < 60:
            raise RuntimeError("交易日历开市日不足 60 个，无法自检")
        self.bars = {c: synth_bars(self.dates, c, TEST_NAMES[c]) for c in TEST_CODES}

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        src = os.path.join(str(signal_env.PROJECT_ROOT), "data", "quant_data.db")
        if os.path.isfile(src):
            shutil.copy2(src, self.db_path)
        conn = sqlite3.connect(self.db_path)
        try:
            bt._init_schema(conn)
            for t in ("signal_backtest_pick", "signal_backtest_run"):
                conn.execute("DELETE FROM %s" % t)
            conn.commit()
        finally:
            conn.close()


def _run_picks(ctx, hold_days=10, top_n=None):
    """跑一次合成历史回测，返回 picks。"""
    days = ctx.dates[: len(ctx.dates) - 10]           # 留出结算余地
    return bt.backtest_over_bars(
        days, ctx.bars, ctx.specs, ctx.params_map,
        top_n or ctx.top_n, hold_days, "synthetic")


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_b1(ctx):
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        for table, required in (("signal_backtest_run", REQUIRED_RUN_COLUMNS),
                                ("signal_backtest_pick", REQUIRED_PICK_COLUMNS),
                                ("signal_backtest_daily", REQUIRED_DAILY_COLUMNS)):
            cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)}
            missing = required - cols
            if missing:
                problems.append("%s 缺列：%s" % (table, sorted(missing)))
        # UNIQUE 约束生效验证
        conn.execute("INSERT INTO signal_backtest_run (run_id, start_date, end_date, "
                     "created_at, backtest_version, signal_version, pool_source, pool_size, "
                     "top_n, hold_days, source_order, sample_count, win_count, win_rate, "
                     "avg_return, median_return, fingerprint, config_fingerprint) "
                     "VALUES ('bt-x', '2026-01-01', '2026-01-31', 'now', 'bt', 'sig', 'custom', "
                     "1, 5, 10, 'sina', 1, 1, 1.0, 1.0, 1.0, 'fp-dup', 'cfg-dup')")
        conn.execute("INSERT INTO signal_backtest_run (run_id, start_date, end_date, "
                     "created_at, backtest_version, signal_version, pool_source, pool_size, "
                     "top_n, hold_days, source_order, sample_count, win_count, win_rate, "
                     "avg_return, median_return, fingerprint, config_fingerprint) "
                     "VALUES ('bt-y', '2026-01-01', '2026-01-31', 'now', 'bt', 'sig', 'custom', "
                     "1, 5, 10, 'sina', 1, 1, 1.0, 1.0, 1.0, 'fp-dup', 'cfg-dup')")
        problems.append("UNIQUE(start_date,end_date,fingerprint) 未生效：重复指纹也能插入")
    except sqlite3.IntegrityError:
        pass
    finally:
        conn.rollback()
        conn.execute("DELETE FROM signal_backtest_daily")
        conn.execute("DELETE FROM signal_backtest_pick")
        conn.execute("DELETE FROM signal_backtest_run")
        conn.commit()
        conn.close()
    return (not problems), (problems or ["三张表结构齐全，UNIQUE 约束生效"])


def check_b2(ctx):
    picks = _run_picks(ctx)
    settled = [p for p in picks if p["return_pct"] is not None]
    problems = []
    if not picks:
        problems.append("合成历史下没有产出任何候选")
    for p in picks:
        if p["code"] not in TEST_CODES:
            problems.append("候选 %s 不在标的池内" % p["code"])
        # 进场价已改为 T+1 开盘价（未结算的候选没有进场价，属正常）
        if p["return_pct"] is not None and (not p["buy_price"] or p["buy_price"] <= 0):
            problems.append("%s %s 已结算但进场价（T+1 开盘）为 0/空"
                            % (p["trade_date"], p["code"]))
    if not settled:
        problems.append("没有已结算样本")
    return (not problems), (problems or ["候选 %d 笔（已结算 %d 笔）"
                                          % (len(picks), len(settled))])


def check_b3(ctx):
    problems = []
    # 给 600001 塞一根「晚于信号日」的未来 K 线，_build_qset 必须拦下
    day = ctx.dates[-1]
    future_date = "2099-01-01"
    leaked = {c: list(bars) for c, bars in ctx.bars.items()}
    leaked["600001"] = leaked["600001"] + [
        fl.Bar(future_date, 9999, 9999, 9999, 9999, 1, 1, "未来")]
    try:
        bt._build_qset(day, leaked, "synthetic", True, "synthetic")
        problems.append("未来数据探针没有被拦下（slice_as_of 未生效）")
    except fl.FutureDataError:
        pass
    return (not problems), (problems or ["未来数据被 slice_as_of 硬断言拦下"])


def check_b4(ctx):
    picks = _run_picks(ctx, hold_days=10)
    settled = [p for p in picks if p["return_pct"] is not None]
    problems = []
    if len(settled) < 3:
        return False, ["已结算样本不足 3 笔，无法核对"]
    for p in settled[:3]:
        bars = ctx.bars[p["code"]]
        future = [b for b in bars if b.date > p["trade_date"]]
        # ★ 进场价 = T+1 开盘价（信号日之后第一根 K 线的 open），不是信号日收盘价
        expect_buy = future[0].open if future else None
        expect_close = future[9].close if len(future) >= 10 else None
        expect_ret = round((expect_close / expect_buy - 1.0) * 100.0, 4)
        if p["buy_price"] != round(expect_buy, 4):
            problems.append("%s %s 进场价 %s != 期望（T+1 开盘 %s）"
                            % (p["trade_date"], p["code"], p["buy_price"], expect_buy))
        if p["hold_close"] != expect_close:
            problems.append("%s %s 结算价 %s != 期望 %s"
                            % (p["trade_date"], p["code"], p["hold_close"], expect_close))
        if p["return_pct"] != expect_ret:
            problems.append("%s %s 收益 %s != 期望 %s"
                            % (p["trade_date"], p["code"], p["return_pct"], expect_ret))
        if p["hold_date"] != future[9].date:
            problems.append("%s %s 结算日 %s != 期望 %s"
                            % (p["trade_date"], p["code"], p["hold_date"], future[9].date))
        if p["hit"] != (1 if expect_ret > 0 else 0):
            problems.append("%s %s 判定 %s != 期望 %s"
                            % (p["trade_date"], p["code"], p["hit"], 1 if expect_ret > 0 else 0))
    return (not problems), (problems or ["抽样的 3 笔：进场价(T+1开盘) / 结算价 / 收益 / "
                                          "结算日 / 判定 全部与手算一致"])


def check_b5(ctx):
    picks = _run_picks(ctx, hold_days=10)
    stats = bt.summarize_picks(picks)
    problems = []
    n = stats["sample_count"]
    if n == 0:
        return False, ["没有已结算样本"]
    rets = sorted(p["return_pct"] for p in picks if p["return_pct"] is not None)
    # 验证汇总公式的数学性质：胜率=赢数/样本、平均=均值、中位=中间值、
    # 最好/最差=max/min，且都带出对应代码与信号日
    if abs(stats["win_rate"] - round(stats["win_count"] / n, 6)) > 1e-12:
        problems.append("胜率 ≠ 赢数/样本：%r" % stats["win_rate"])
    if abs(stats["avg_return"] - round(sum(rets) / n, 4)) > 1e-12:
        problems.append("平均收益 ≠ 均值：%r" % stats["avg_return"])
    if abs(stats["median_return"] - round(rets[n // 2], 4)) > 1e-12:
        problems.append("中位收益 ≠ 排序中位：%r" % stats["median_return"])
    best = max(picks, key=lambda p: p["return_pct"] or -1e18)
    worst = min(picks, key=lambda p: p["return_pct"] if p["return_pct"] is not None else 1e18)
    if stats["best_return"] != best["return_pct"] or stats["best_code"] != best["code"] \
            or stats["best_date"] != best["trade_date"]:
        problems.append("最好一笔汇总与明细不符")
    if stats["worst_return"] != worst["return_pct"] or stats["worst_code"] != worst["code"] \
            or stats["worst_date"] != worst["trade_date"]:
        problems.append("最差一笔汇总与明细不符")
    if stats["pending_count"] != len(picks) - n:
        problems.append("未结算数不符：%r" % stats["pending_count"])
    return (not problems), (problems or [
        "样本 %d / 胜率 %.1f%% / 平均 %.2f%% / 中位 %.2f%% / 最好 %.2f%% / 最差 %.2f%% / 未结算 %d"
        % (n, stats["win_rate"] * 100, stats["avg_return"], stats["median_return"],
           stats["best_return"], stats["worst_return"], stats["pending_count"])])


def check_b6(ctx):
    problems = []
    meta = {
        "run_id": "bt-x", "start_date": "2026-01-01", "end_date": "2026-01-31",
        "created_at": "now", "backtest_version": bt.BACKTEST_VERSION,
        "signal_version": "signal-0.1.0", "pool_source": "custom", "pool_size": 4,
        "top_n": 5, "hold_days": 10, "source_order": "sina",
        "sample_count": 2, "win_count": 1, "win_rate": 0.5, "avg_return": 1.0,
        "median_return": 1.0, "best_return": 2.0, "best_code": "600001",
        "best_date": "2026-01-02", "worst_return": -1.0, "worst_code": "600002",
        "worst_date": "2026-01-03", "pending_count": 0,
        "fingerprint": "md5:same-fp", "config_fingerprint": "sha256:cfg", "note": None,
    }
    pick = [{"run_id": "bt-x", "trade_date": "2026-01-02", "code": "600001",
             "name": "合成股A", "close": 10.0, "hold_close": 10.5,
             "hold_date": "2026-01-16", "return_pct": 5.0, "hit": 1, "note": None}]
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        conn.execute("DELETE FROM signal_backtest_pick")
        conn.execute("DELETE FROM signal_backtest_run")
        conn.commit()
        reused1 = bt._save(conn, meta, pick)
        count1 = bt.count_rows(conn, "signal_backtest_pick")
        reused2 = bt._save(conn, meta, pick)
        count2 = bt.count_rows(conn, "signal_backtest_pick")
        if reused1:
            problems.append("首次写入就判定为复用")
        if not reused2:
            problems.append("同参重跑没有复用")
        if count1 != len(pick) or count2 != count1:
            problems.append("行数变化：首写 %s / 重跑 %s" % (count1, count2))
    finally:
        conn.close()
    return (not problems), (problems or ["首写 1 行，同参重跑复用、行数不增"])


def check_b7(ctx):
    problems = []
    # 直接构造合法 meta/picks，验证 _save 只动自己的三张表
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        meta = {
            "run_id": "bt-ro", "start_date": "2026-01-01", "end_date": "2026-01-31",
            "created_at": "now", "backtest_version": bt.BACKTEST_VERSION,
            "signal_version": "signal-0.1.0", "pool_source": "custom", "pool_size": 1,
            "top_n": 5, "hold_days": 10, "source_order": "sina",
            "sample_count": 1, "win_count": 1, "win_rate": 1.0, "avg_return": 5.0,
            "median_return": 5.0, "best_return": 5.0, "best_code": "600001",
            "best_date": "2026-01-02", "worst_return": None, "worst_code": None,
            "worst_date": None, "pending_count": 0,
            "fingerprint": "md5:ro-fp", "config_fingerprint": "sha256:cfg", "note": None,
        }
        pick = [{"run_id": "bt-ro", "trade_date": "2026-01-02", "code": "600001",
                 "name": "合成股A", "close": 10.0, "hold_close": 10.5,
                 "hold_date": "2026-01-16", "return_pct": 5.0, "hit": 1, "note": None}]
        conn.execute("DELETE FROM signal_backtest_daily")
        conn.execute("DELETE FROM signal_backtest_pick")
        conn.execute("DELETE FROM signal_backtest_run")
        # 临时库是从主库复制的，先清空上游信号表，才能验证「回测不写上游」
        for t in ("signal_factor_value", "signal_row", "signal_run", "signal_meta"):
            conn.execute("DELETE FROM %s" % t)
        conn.commit()
        bt._save(conn, meta, pick)
        up = {t: bt.count_rows(conn, t) for t in
              ("signal_backtest_run", "signal_backtest_pick", "signal_backtest_daily",
               "signal_run", "signal_row", "signal_factor_value")}
        if up["signal_backtest_run"] != 1 or up["signal_backtest_pick"] != 1:
            problems.append("回测表行数不对：%s" % up)
        if up["signal_run"] or up["signal_row"] or up["signal_factor_value"]:
            problems.append("上游信号表被回测写入了：%s" % up)
    finally:
        conn.close()
    return (not problems), (problems or ["只写 signal_backtest_run/pick/daily，上游信号表保持 0 行"])


def check_b8(ctx):
    picks = _run_picks(ctx, hold_days=100000)      # 持有期远超历史
    pending = [p for p in picks if p["return_pct"] is None]
    problems = []
    if not pending:
        problems.append("没有产生未结算样本")
    for p in pending:
        if p["hold_close"] is not None or p["hold_date"] is not None:
            problems.append("未结算样本带上了结算价/结算日")
        if not p["note"]:
            problems.append("未结算样本没有说明原因")
    return (not problems), (problems or ["%d 笔未结算，note 均说明原因" % len(pending)])


def check_b9(ctx):
    problems = []
    root = str(signal_env.PROJECT_ROOT)
    py = sys.executable
    try:
        help_proc = subprocess.run(
            [py, os.path.join(root, "qs.py"), "signal-backtest", "--help"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        out = (help_proc.stdout or "") + (help_proc.stderr or "")
        for mark in ("未实现", "not implemented"):
            if mark in out:
                problems.append("help 输出里出现 %s" % mark)
        for mark in ("--start", "--hold", "--action", "--top-n"):
            if mark not in out:
                problems.append("help 里缺 %s" % mark)
        list_proc = subprocess.run(
            [py, os.path.join(root, "qs.py"), "signal-backtest", "--action", "list"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        if list_proc.returncode not in (0, 2):
            problems.append("list 退出码异常：%s" % list_proc.returncode)
    except Exception as exc:                       # noqa: BLE001
        problems.append("跑 qs.py 时出错：%s: %s" % (type(exc).__name__, exc))
    return (not problems), (problems or ["qs.py signal-backtest 入口链路通，无「未实现」"])


def check_b10(ctx):
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(signal_backtest_run)")}
        missing = REQUIRED_RUN_COLUMNS - cols
        if missing:
            problems.append("signal_backtest_run 缺统计列：%s" % sorted(missing))
    finally:
        conn.close()
    return (not problems), (problems or ["run 表含 样本/胜率/平均/中位/最好最差/未结算 全字段"])


def check_b11(ctx):
    """B11 组合净值曲线 + 四个指标：曲线形态、落库、与独立重算逐项一致。

    ★ 「独立重算」指的是：从**落库后读回来的** daily_return / weight 序列出发，
      用一段手写的直接循环重新算 权益 / 年化 / 回撤 / 夏普 / 换手，再与 run 表里
      落库的四个指标比 —— 不是「调用一下看它没报错」。
      （只有 244 这一个常数取模块常量：跨脚本的独立硬编码复核是批2
        scripts/verify_metrics.py 的职责；本判据验的是**公式实现**对不对。）
    """
    problems = []
    # ---- 1) 曲线形态：合成数据直接跑 build_portfolio_daily ----
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]
    bars = {}
    for code, step in (("600001", 0.01), ("600002", -0.01)):
        bs, p = [], 10.0
        for d in days:
            c = round(p * (1 + step), 4)
            bs.append(fl.Bar(d, p, max(p, c), min(p, c), c, 1000.0, 1000.0 * p, code))
            p = c
        bars[code] = bs
    picks = [{"trade_date": days[0], "code": "600001", "buy_price": 10.0},
             {"trade_date": days[0], "code": "600002", "buy_price": 10.0}]
    rows = bt.build_portfolio_daily(days, bars, picks, top_n=2, hold_days=2)
    if not rows:
        problems.append("组合曲线为空")
    else:
        head = rows[0]
        if (head["equity"] != 1.0 or head["weight"] != 0.0
                or head["daily_return"] is not None):
            problems.append("起点行不对（应为 净值 1 / 仓位 0 / 收益空）：%s"
                            % {k: head[k] for k in ("equity", "weight", "daily_return")})
        # top_n=2 / hold_days=2 → 分母 4；建仓后当日在仓 2 只 → w = 2/4 = 0.5
        for idx in (1, 2):
            if len(rows) <= idx or abs(rows[idx]["weight"] - 0.5) > 1e-12:
                problems.append("第 %d 行仓位不对（期望 0.5）：%s"
                                % (idx, rows[idx]["weight"] if len(rows) > idx else None))

    # ---- 2) 落库 + 从库里读回，独立重算 ----
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        for t in ("signal_backtest_daily", "signal_backtest_pick",
                  "signal_backtest_run"):
            conn.execute("DELETE FROM %s" % t)
        conn.commit()
        m = mt.compute_all([r["daily_return"] for r in rows],
                           [r["weight"] for r in rows])
        meta = {
            "run_id": "bt-m", "start_date": "2026-01-01", "end_date": "2026-01-31",
            "created_at": "now", "backtest_version": bt.BACKTEST_VERSION,
            "signal_version": "signal-0.1.0", "pool_source": "custom", "pool_size": 2,
            "top_n": 2, "hold_days": 2, "source_order": "sina",
            "sample_count": 0, "win_count": 0, "win_rate": 0.0, "avg_return": 0.0,
            "median_return": 0.0, "pending_count": 0,
            "fingerprint": "md5:metric-fp", "config_fingerprint": "sha256:cfg",
            "note": None,
            "annual_return": bt._nan_to_none(m["annual_return"]),
            "sharpe": bt._nan_to_none(m["sharpe"]),
            "turnover_total": bt._nan_to_none(m["turnover_total"]),
            "turnover_annual": bt._nan_to_none(m["turnover_annual"]),
            "total_return": bt._nan_to_none(m["total_return"]),
            "max_drawdown": bt._nan_to_none(m["max_drawdown"]),
            "win_rate_daily": bt._nan_to_none(m["win_rate_daily"]),
            "n_days": int(m["n_days"]),
        }
        bt._save(conn, meta, [], rows)
        got = conn.execute(
            "SELECT annual_return, sharpe, turnover_total, turnover_annual, "
            "total_return, max_drawdown, win_rate_daily, n_days "
            "FROM signal_backtest_run WHERE run_id='bt-m'").fetchone()
        db = list(conn.execute("SELECT daily_return, weight FROM signal_backtest_daily "
                               "WHERE run_id='bt-m' ORDER BY trade_date"))
        if not got or got[0] is None:
            problems.append("九项指标没有落库（run 行为空或值为 NULL）")
        elif len(db) != len(rows):
            problems.append("组合曲线行数不对：库里 %d / 期望 %d" % (len(db), len(rows)))
        else:
            rr = [float("nan") if x[0] is None else float(x[0]) for x in db]
            ww = [float(x[1]) for x in db]
            n = len([v for v in rr if not _math.isnan(v)])
            eq = [1.0]
            for t in range(1, len(rr)):
                eq.append(eq[-1] * (1.0 + rr[t]))
            total = eq[-1] / eq[0] - 1.0
            ann = (1.0 + total) ** (mt.TRADING_DAYS_PER_YEAR / float(n)) - 1.0
            peak, mdd = 1.0, 0.0
            for e in eq:
                peak = max(peak, e)
                mdd = max(mdd, 1.0 - e / peak)
            vals = [v for v in rr if not _math.isnan(v)]
            mean = sum(vals) / float(n)
            std = _math.sqrt(sum((v - mean) ** 2 for v in vals) / float(n - 1))
            sh = mean / std * _math.sqrt(mt.TRADING_DAYS_PER_YEAR)
            wr = sum(1 for v in vals if v > 0) / float(n)
            prev, turn = ww[0], 0.0
            for t in range(1, len(ww)):
                turn += abs(ww[t] - prev)
                prev = ww[t]
            for name, mine, theirs, tol in (
                    ("annual_return", ann, got[0], 1e-9),
                    ("sharpe", sh, got[1], abs(sh) * 1e-6 + 1e-12),
                    ("turnover_total", turn, got[2], 1e-9),
                    ("turnover_annual",
                     turn * mt.TRADING_DAYS_PER_YEAR / float(n), got[3], 1e-9),
                    ("total_return", total, got[4], 1e-9),
                    ("max_drawdown", mdd, got[5], 1e-9),
                    ("win_rate_daily", wr, got[6], 1e-9),
                    ("n_days", n, got[7], 0.0)):
                if theirs is None or abs(mine - theirs) > tol:
                    problems.append("%s 与独立重算不一致：重算 %.12f / 落库 %s"
                                    % (name, mine, theirs))
    finally:
        conn.close()
    return (not problems), (problems or [
        "曲线形态正确；九项指标落库且与「读回序列后独立重算」逐项一致"])


def check_b12(ctx):
    """B12 幂等补空：老 run 只补「还是 NULL」的新列，既有数字与曲线都不重复写。"""
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        bt._init_schema(conn)
        for t in ("signal_backtest_daily", "signal_backtest_pick",
                  "signal_backtest_run"):
            conn.execute("DELETE FROM %s" % t)
        conn.execute(
            "INSERT INTO signal_backtest_run (run_id, start_date, end_date, created_at, "
            "backtest_version, signal_version, pool_source, pool_size, top_n, hold_days, "
            "source_order, sample_count, win_count, win_rate, avg_return, median_return, "
            "pending_count, fingerprint, config_fingerprint, note) VALUES "
            "('bt-old','2026-01-01','2026-01-31','old','bt','sig','custom',1,5,10,"
            "'sina',7,3,0.428571,0.5,0.25,0,'md5:old-fp','sha256:cfg','老记录')")
        conn.commit()
        cols = [d[1] for d in conn.execute("PRAGMA table_info(signal_backtest_run)")]
        before = dict(zip(cols, conn.execute(
            "SELECT * FROM signal_backtest_run WHERE run_id='bt-old'").fetchone()))
        meta = {
            "start_date": "2026-01-01", "end_date": "2026-01-31",
            "fingerprint": "md5:old-fp",
            "annual_return": 0.5, "sharpe": 2.0,
            "turnover_total": 1.5, "turnover_annual": 3.0,
            "total_return": 0.25, "max_drawdown": 0.1,
            "win_rate_daily": 0.55, "n_days": 2,
        }
        rows = [
            {"trade_date": "2026-01-01", "equity": 1.0, "position_value": 0.0,
             "weight": 0.0, "daily_return": None, "holding_count": 0, "note": "起点"},
            {"trade_date": "2026-01-02", "equity": 1.1, "position_value": 1.1,
             "weight": 1.0, "daily_return": 0.1, "holding_count": 5, "note": None},
        ]
        reused = bt._save(conn, meta, [], rows)
        after = dict(zip(cols, conn.execute(
            "SELECT * FROM signal_backtest_run WHERE run_id='bt-old'").fetchone()))
        if not reused:
            problems.append("同指纹没有复用，反而当成新 run 了")
        if bt.count_rows(conn, "signal_backtest_run") != 1:
            problems.append("run 表行数变多：%d" % bt.count_rows(conn, "signal_backtest_run"))
        for k in ("sample_count", "win_count", "win_rate", "avg_return",
                  "median_return", "note"):
            if after[k] != before[k]:
                problems.append("既有列被覆盖：%s %s → %s" % (k, before[k], after[k]))
        for k in ("annual_return", "sharpe", "turnover_total", "turnover_annual",
                  "total_return", "max_drawdown", "win_rate_daily", "n_days"):
            if after[k] is None:
                problems.append("新列没补上：%s" % k)
        if bt.count_rows(conn, "signal_backtest_daily") != len(rows):
            problems.append("组合曲线没补落：%d 行"
                            % bt.count_rows(conn, "signal_backtest_daily"))
        bt._save(conn, meta, [], rows)            # 再补一次：曲线不该重复写
        if bt.count_rows(conn, "signal_backtest_daily") != len(rows):
            problems.append("重复补落曲线：%d 行"
                            % bt.count_rows(conn, "signal_backtest_daily"))
    finally:
        conn.close()
    return (not problems), (problems or [
        "老 run 只补了 NULL 的八个新列；既有数字一字未动，曲线也不重复写"])


def check_b13(ctx):
    """B13 自动复核：run 收尾真的会跑独立复核；篡改报告值后必须报出。

    ★ 两半都要真做，不能只看「有没有接上」：
      前半：真的跑一次 run_backtest（取数换成合成行情，**不联网**），
            断言收尾自动产出了复核结论、且结论是通过的；
      后半：**真构造一次违规** —— 把刚落的 sharpe 改掉，再复核一次，
            必须报 FAIL 并写出 monitor_heartbeat(layer='metrics')。
            「永远绿的检查」值得怀疑，所以这里不让它有永远绿的可能。
      全程在自检工作库（主库副本）上做，主库一个字节都不碰。
    """
    problems = []
    real_fetch = bt.fetch_history_bars

    def _fake_fetch(codes, start_day, end_day, name_of, order):
        """合成行情替身：只在两次自检之间生效，绝不联网。"""
        out, src = {}, {}
        for c in codes:
            key = str(c)
            if key == "sh000001":
                out[key] = synth_bars(ctx.dates, key, "上证指数")
            else:
                name = name_of(key) if callable(name_of) else None
                out[key] = synth_bars(ctx.dates, key, name or key)
            src[key] = "synthetic"
        return out, src, []

    conn = sqlite3.connect(ctx.db_path)
    conn.row_factory = sqlite3.Row
    try:
        bt._init_schema(conn)
        for t in ("signal_backtest_daily", "signal_backtest_pick",
                  "signal_backtest_run"):
            conn.execute("DELETE FROM %s" % t)
        conn.commit()
        conn.close()

        bt.fetch_history_bars = _fake_fetch
        try:
            res = bt.run_backtest(start_date=ctx.dates[0],
                                  end_date=ctx.dates[-12],
                                  cfg=ctx.cfg, db=ctx.db_path, quiet=True)
        finally:
            bt.fetch_history_bars = real_fetch

        mc = getattr(res, "metrics_check", None) or {}
        if not mc:
            problems.append("run 收尾没有产出复核结论 —— 自动复核没接上")
        elif mc.get("error"):
            problems.append("自动复核报工具故障：%s" % mc.get("detail"))
        elif not mc.get("ok"):
            problems.append("自动复核没通过（数据本身不一致？）：%s" % mc.get("detail"))
        elif mc.get("compared", 0) < 9:
            problems.append("自动复核只比了 %d 项，九项没比全" % mc.get("compared", 0))

        # ---- 后半：真构造违规 ----
        conn2 = sqlite3.connect(ctx.db_path)
        conn2.row_factory = sqlite3.Row
        try:
            row = conn2.execute("SELECT sharpe FROM signal_backtest_run WHERE run_id=?",
                                (res.run_id,)).fetchone()
            if row is None or row["sharpe"] is None:
                problems.append("刚落的 run 没有 sharpe，无法做篡改演示")
            else:
                good = float(row["sharpe"])
                conn2.execute("UPDATE signal_backtest_run SET sharpe=? WHERE run_id=?",
                              (good + 0.75, res.run_id))
                conn2.commit()
                bad = mcheck.verify_run(conn2, "backtest", res.run_id,
                                        trade_date=res.end_date)
                if bad.get("ok"):
                    problems.append("篡改了 sharpe 却仍然报通过 —— 复核是永远绿的")
                if not bad.get("fail_count"):
                    problems.append("篡改后 fail_count 为 0，没有定位到出问题的项")
                hb = conn2.execute(
                    "SELECT status, detail FROM monitor_heartbeat WHERE layer='metrics' "
                    "AND trade_date=? AND last_record_id=?",
                    (str(res.end_date), res.run_id)).fetchone()
                if hb is None:
                    problems.append("复核报出问题了，但没有写 monitor_heartbeat(layer='metrics')")
                elif hb["status"] != "missing":
                    problems.append("监控记录 status 不是约定值：%s" % hb["status"])
                # 复原，免得影响后续判据
                conn2.execute("UPDATE signal_backtest_run SET sharpe=? WHERE run_id=?",
                              (good, res.run_id))
                conn2.commit()
                if problems:
                    return False, problems
                return True, [
                    "run 收尾自动复核已执行：%d 项在容差内（run %s）"
                    % (mc.get("compared", 0), res.run_id),
                    "真构造违规：篡改 sharpe %.6f → %.6f 后复核报出，"
                    "并写下 monitor_heartbeat(layer='metrics', status='missing')"
                    % (good, good + 0.75)]
        finally:
            conn2.close()
        return (not problems), (problems or ["自动复核已执行"])
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="量化系统信号层回测自检")
    parser.add_argument("--run-dir", default=os.path.join(HERE, "_verify_work_backtest"),
                        help="自检工作区（会被清空重建）")
    parser.add_argument("--report", default=os.path.join(HERE, "verify_backtest_report.txt"),
                        help="自检报告输出文件")
    args = parser.parse_args(argv)

    run_dir = os.path.abspath(args.run_dir)
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)
    os.makedirs(run_dir, exist_ok=True)

    class Tee:
        def __init__(self, path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            self.file = open(path, "w", encoding="utf-8")

        def write(self, text):
            out = sys.__stdout__
            try:
                out.write(text)
            except UnicodeEncodeError:
                enc = getattr(out, "encoding", None) or "utf-8"
                out.write(text.encode(enc, "replace").decode(enc, "replace"))
            self.file.write(text)

        def flush(self):
            sys.__stdout__.flush()
            self.file.flush()

    report_path = os.path.abspath(args.report)
    tee = Tee(report_path)
    sys.stdout = tee

    print("=" * 72)
    print("量化系统 · 信号层回测自检报告")
    print("=" * 72)
    print("运行时刻：%s（东八区 %s）" % (dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                                        dt.datetime.now(bt.CAPTURED_TZ).strftime("%Y-%m-%d %H:%M:%S")))
    print("Python：%s" % sys.version.split()[0])
    print("SQLite：%s" % sqlite3.sqlite_version)
    print("回测版本：%s（复用信号层 %s）" % (bt.BACKTEST_VERSION, signal_env.SIGNAL_VERSION))
    print("工作区：%s" % run_dir)
    print("数据库：%s" % os.path.join(run_dir, "quant_data.db"))
    print("")

    ctx = Context(run_dir)
    checker = Checker()
    checker.run("B1", "建表结构：两张回测表列齐全，UNIQUE 约束生效", lambda: check_b1(ctx))
    checker.run("B2", "合成历史下回测跑通：候选在池内、进场价有效", lambda: check_b2(ctx))
    checker.run("B3", "as-of 纪律：未来 K 线探针被 slice_as_of 拦下", lambda: check_b3(ctx))
    checker.run("B4", "收益 / 结算价 / 结算日 / 判定：抽样与手算一致", lambda: check_b4(ctx))
    checker.run("B5", "汇总统计：胜率 / 平均 / 中位 / 最好最差与手算一致", lambda: check_b5(ctx))
    checker.run("B6", "幂等与指纹：同参重跑复用、行数不增", lambda: check_b6(ctx))
    checker.run("B7", "只读上游：回测落库只写自己的表", lambda: check_b7(ctx))
    checker.run("B8", "未结算路径：持有期超历史时如实标注", lambda: check_b8(ctx))
    checker.run("B9", "命令行冒烟：qs.py signal-backtest 能拉起", lambda: check_b9(ctx))
    checker.run("B10", "汇总字段齐全：run 表含全部统计列", lambda: check_b10(ctx))
    checker.run("B11", "组合曲线与九项指标：形态 / 落库 / 独立重算一致",
                lambda: check_b11(ctx))
    checker.run("B12", "幂等补空：老 run 只补 NULL 的新列，既有数字不动",
                lambda: check_b12(ctx))
    checker.run("B13", "自动复核：run 收尾真的会复核；篡改报告值必须报出",
                lambda: check_b13(ctx))

    passed, failed = checker.summary()
    print("")
    print("降级项与已知限制：")
    print("  · 自检全程不联网：历史 K 线用真实交易日历 + 本地合成走势，只验证逻辑。")
    print("  · 自检工作区可随时删除：%s" % run_dir)
    print("  · 完整报告：%s" % report_path)
    tee.file.close()
    sys.stdout = sys.__stdout__
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
