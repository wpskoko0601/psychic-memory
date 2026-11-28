# -*- coding: utf-8 -*-
"""时序哨兵自检（一条判据一个 PASS/FAIL，退出码 0/1）。第三批。

判据清单：
  T1  契约同源：docs 里的契约原文与 timing_guard.CONTRACT 逐字相同
  T2  契约文档并列了「契约 vs 现状」（不许只写契约、不写现状差异）
  T3  正例：ensure_decision_as_of 对 ≤T 的日期清单不抛，并返回决策日本身
  T4  异常类唯一：全仓只有一处 FutureDataError 的类定义，且三处入口引用同一对象
  T5  反例：ensure_decision_as_of 混入 T+1 → 抛 FutureDataError，消息点名决策日与越界日
  T6  ensure_bars_as_of 正例（全 ≤T）不抛 / 反例（最后一根是 T+1）抛
  T7  边界：==T 不算越界；None 与空清单不报错；返回值就是决策日
  T8  ★验收（模拟盘）：人为构造引用 T+1 数据的决策 → _replay() 抛 FutureDataError
  T9  ★验收（回测）：两道切片防线同时短路 → 决策真拿到 T+1 的 K 线 → 哨兵仍必须抛
  T10 不误伤现状：真库原地重放，终态数字与指纹与库内那次运行逐分一致
  T11 取舍如实：ensure_bars_as_of 只比较每只票最后一根 K 线（文档写明了这个前提）
  T12 命令行冒烟：qs.py help 退出码 0，且清单里有 timing-selfcheck
  T13 ★验收（Q8）：乱序夹带 T+1 —— 第一层（只比最后一根）漏，第二层逐根必须抓住
  T14 ★验收（Q8）：库副本里真注入一根乱序夹带 → timing-sweep 报违规并留痕；
                   留痕 append-only（唯一写入口、层名校验、全仓无改/删）

T8 / T9 / T13 / T14 是**真构造**违规（不留假破坏）：T8 把真库副本里某份计划引用的
信号行情整体挪到 T+1；T9 把 fl.slice_as_of 与 backtest_core._history_as_of 两个切片
函数同时替换成「原样返回」，逼决策真的拿到未来 K 线，看哨兵响不响；T13 / T14 针对
Q8 新增的第二层 —— 真造一份「最后一根 ≤T、中间夹了一根 T+1」的乱序数据，先证明
第一层确实漏（这是取舍，不是 bug），再证明第二层逐根把它抓出来，最后把注入落到
真库副本上跑一遍 `timing-sweep`，看它报不报、留不留痕。
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import sqlite3
import subprocess
import sys
import traceback

_HERE = os.path.dirname(os.path.abspath(__file__))                     # src/quant/core
_SRC_DIR = os.path.dirname(os.path.dirname(_HERE))                     # src
_PROJECT_ROOT = os.path.dirname(_SRC_DIR)                              # 项目根
for _p in (os.path.join(_SRC_DIR, "quant", "signals"),
           os.path.join(_SRC_DIR, "quant", "portfolio"),
           os.path.join(_SRC_DIR, "quant", "simulation"),
           os.path.join(_SRC_DIR, "quant", "audit"),
           os.path.join(_SRC_DIR, "quant", "data"),
           _SRC_DIR, _PROJECT_ROOT):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import signal_env                        # noqa: E402  （挂路径 + 读配置）
import factor_lib as fl                  # noqa: E402
import backtest_core as bt               # noqa: E402
import simulation_env                    # noqa: E402
import simulation_core as sim_core       # noqa: E402
from quant.core import timing_guard as tg    # noqa: E402

PROJECT_ROOT = str(signal_env.PROJECT_ROOT)
REAL_DB = os.path.join(PROJECT_ROOT, "data", "quant_data.db")
CONTRACT_DOC = os.path.join(PROJECT_ROOT, tg.CONTRACT_DOC_REL)
QS_PY = os.path.join(PROJECT_ROOT, "qs.py")

TRADE_DAY = "2026-09-30"                 # 合成夹具用的信号日
SYNTH_CODES = ("600519", "000001")       # 两个合成标的（够跑因子，不必多）
SCAN_SKIP_DIRS = ("__pycache__", ".git", "node_modules",
                  "_verify_work", "_verify_work_order", "_verify_work_timing",
                  "_verify_work_backtest")


class Checker:
    def __init__(self):
        self.passed: list = []
        self.failed: list = []

    def run(self, name: str, title: str, fn):
        try:
            ok, details = fn()
        except Exception as exc:                       # noqa: BLE001
            ok = False
            details = ["自检本身抛异常：%s: %s" % (type(exc).__name__, exc),
                       traceback.format_exc(limit=3).strip().splitlines()[-1]]
        print("")
        print("[%s] %s" % ("PASS" if ok else "FAIL", title))
        for line in details:
            print("       %s" % line)
        (self.passed if ok else self.failed).append(name)

    def summary(self) -> bool:
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (
            len(self.passed) + len(self.failed), len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        return not self.failed


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------
def _synth_bars(dates, code: str):
    """确定性合成日线（不联网）：走势由 code 决定，波动小、不触涨跌停。

    这里刻意不 import verify_backtest.synth_bars —— 自检之间互相依赖会让
    「单独跑某一份自检」变得不可能。
    """
    seed = int(hashlib.sha256(("timing|" + code).encode()).hexdigest()[:8], 16)
    price = 8.0 + (seed % 400) / 100.0
    out = []
    for i, day in enumerate(dates):
        move = ((seed >> (i % 16)) % 7 - 3) * 0.004
        close = round(max(1.0, price * (1.0 + move)), 2)
        high = round(close * 1.004, 2)
        low = round(close * 0.996, 2)
        open_ = round((high + low) / 2.0, 2)
        vol = 1_000_000.0 + (seed % 1000) * 100.0
        out.append(fl.Bar(day, open_, high, low, close, vol, round(close * vol, 0), code))
        price = close
    return out


def _synth_dates(conn, n: int):
    """从真实交易日历取最近 n 个开市日（升序）。"""
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange = ? AND is_open = 1 "
        "ORDER BY cal_date DESC LIMIT ?", ("SSE", int(n))).fetchall()
    return sorted(str(r[0]) for r in rows)


class Context:
    """自检环境：真库的两份副本（一份做模拟盘探针、一份做只读重放）+ 合成行情。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.notes = []
        if os.path.isdir(run_dir):
            shutil.rmtree(run_dir)
        os.makedirs(run_dir, exist_ok=True)
        self.tamper_db = os.path.join(run_dir, "sim_tamper.db")
        self.pristine_db = os.path.join(run_dir, "sim_pristine.db")
        if not os.path.isfile(REAL_DB):
            raise RuntimeError("找不到主库：%s" % REAL_DB)
        shutil.copy2(REAL_DB, self.tamper_db)
        shutil.copy2(REAL_DB, self.pristine_db)
        self.notes.append("真库副本：%s / %s（探针只在副本上改，绝不碰主库）"
                          % (os.path.basename(self.pristine_db),
                             os.path.basename(self.tamper_db)))
        self.cfg = signal_env.load_cfg()
        self.specs = fl.all_factors()
        self.params_map = {s.name: fl.resolve_params(s, self.cfg, signal_env.cget_float)
                           for s in self.specs}
        conn = sqlite3.connect(REAL_DB)
        try:
            cal = _synth_dates(conn, 60)
        finally:
            conn.close()
        if len(cal) < 40:
            raise RuntimeError("交易日历开市日不足 40 个，无法构造合成行情")
        self.dates = cal
        self.bars = {c: _synth_bars(cal, c) for c in SYNTH_CODES}

    def connect(self, path: str):
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn


def _read(path: str) -> str:
    with open(path, encoding="utf-8", errors="replace") as fh:
        return fh.read()


def _next_open_day(conn, day: str) -> str:
    row = conn.execute(
        "SELECT MIN(cal_date) AS d FROM trade_calendar WHERE exchange = ? AND is_open = 1 "
        "AND cal_date > ?", ("SSE", str(day))).fetchone()
    return str(row["d"]) if row and row["d"] else ""


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_t1(ctx):
    """契约同源：docs 里的原文与代码常量逐字相同。"""
    if not os.path.isfile(CONTRACT_DOC):
        return False, ["契约文档不存在：%s" % CONTRACT_DOC]
    body = _read(CONTRACT_DOC)
    hit = tg.CONTRACT in body
    return hit, [
        "契约常量 timing_guard.CONTRACT：%s" % tg.CONTRACT,
        "文档：%s" % os.path.relpath(CONTRACT_DOC, PROJECT_ROOT),
        "逐字比对：%s" % ("一致（文档与代码认同一句话）" if hit else "**不一致**，请同步两边"),
    ]


def check_t2(ctx):
    """契约文档并列了「契约 vs 现状」。"""
    body = _read(CONTRACT_DOC)
    need = ["契约 vs 现状", "T 日收盘价", "未建模", "Q3"]
    missing = [k for k in need if k not in body]
    ok = not missing
    return ok, [
        "必备内容：%s" % "、".join(need),
        "缺失：%s" % ("无" if not missing else "、".join(missing)),
        "口径差异必须在文档里并列写明：只写契约不写现状 = 把「应该」当成「已经是」",
    ]


def check_t3(ctx):
    """正例：≤T 的日期清单不抛，返回决策日。"""
    dates = ["2026-09-28", "2026-09-29", "2026-09-30", None]
    got = tg.ensure_decision_as_of(TRADE_DAY, dates, where="自检 T3")
    ok = got == TRADE_DAY
    return ok, [
        "决策日 %s，引用日期 %s" % (TRADE_DAY, dates),
        "结果：未抛异常，返回 %r（应等于决策日）" % got,
    ]


def check_t4(ctx):
    """异常类唯一 + 三处入口引用同一个对象。"""
    same_class = fl.FutureDataError is tg.FutureDataError
    same_bars = bt._ensure_bars_as_of is tg.ensure_bars_as_of
    same_dec = sim_core._ensure_decision_as_of is tg.ensure_decision_as_of
    # 全仓扫描「FutureDataError 的类定义」处数。
    # 针脚由「关键字 + 类名的两截」拼出来，而不是写整串字面量：
    # 否则本文件自己就含这串文本，会被扫成第二处（第一次跑就撞了这个假阳性）。
    needle = "class " + "FutureData" + "Error"
    hits = []
    for root, dirs, files in os.walk(PROJECT_ROOT):
        dirs[:] = [d for d in dirs if d not in SCAN_SKIP_DIRS]
        for fn in files:
            if not fn.endswith(".py"):
                continue
            path = os.path.join(root, fn)
            try:
                text = _read(path)
            except OSError:
                continue
            if needle in text:
                hits.append(os.path.relpath(path, PROJECT_ROOT))
    ok = same_class and same_bars and same_dec and len(hits) == 1
    return ok, [
        "factor_lib.FutureDataError is timing_guard.FutureDataError：%s" % same_class,
        "backtest_core / simulation_core 用的守卫就是本模块的函数：%s / %s"
        % (same_bars, same_dec),
        "全仓该类定义处：%d 个%s"
        % (len(hits), "（%s）" % "、".join(hits) if hits else ""),
        "要求恰好 1 处——同一个错误有两个异常类，except 就会漏接",
    ]


def check_t5(ctx):
    """反例：混入 T+1 → 抛 FutureDataError，消息点名越界日。"""
    bad_day = "2026-10-08"
    raised = ""
    try:
        tg.ensure_decision_as_of(TRADE_DAY, ["2026-09-29", TRADE_DAY, bad_day],
                                 where="自检 T5")
        return False, ["混入 %s 也没抛异常（不合格）" % bad_day]
    except tg.FutureDataError as exc:
        raised = str(exc)
    ok = (bad_day in raised) and (TRADE_DAY in raised) and ("as-of" in raised)
    return ok, [
        "决策日 %s，引用的行情里混进了 %s（T+1）" % (TRADE_DAY, bad_day),
        "结果：FutureDataError —— %s" % raised[:160],
        "消息含决策日 / 越界日 / 契约字样：%s" % ok,
    ]


def check_t6(ctx):
    """ensure_bars_as_of 正例不抛、反例抛。"""
    good = {SYNTH_CODES[0]: [fl.Bar("2026-09-29", 1, 1, 1, 1, 0, 0),
                             fl.Bar(TRADE_DAY, 1, 1, 1, 1, 0, 0)]}
    bad = {SYNTH_CODES[0]: [fl.Bar(TRADE_DAY, 1, 1, 1, 1, 0, 0),
                            fl.Bar("2026-10-08", 9, 9, 9, 9, 0, 0)]}
    tg.ensure_bars_as_of(TRADE_DAY, good, where="自检 T6")     # 不该抛
    raised = ""
    try:
        tg.ensure_bars_as_of(TRADE_DAY, bad, where="自检 T6")
        return False, ["最后一根是 T+1 的 K 线也没抛（不合格）"]
    except tg.FutureDataError as exc:
        raised = str(exc)
    ok = ("2026-10-08" in raised) and (SYNTH_CODES[0] in raised)
    return ok, [
        "正例（最后一根 = %s）未抛异常" % TRADE_DAY,
        "反例（最后一根 = 2026-10-08）：FutureDataError —— %s" % raised[:160],
        "消息点名代码与越界日期：%s" % ok,
    ]


def check_t7(ctx):
    """边界：==T 不算越界；None / 空清单不报错；返回值是决策日。"""
    got1 = tg.ensure_decision_as_of(TRADE_DAY, [TRADE_DAY], where="自检 T7")
    got2 = tg.ensure_decision_as_of(TRADE_DAY, [], where="自检 T7")
    got3 = tg.ensure_decision_as_of(TRADE_DAY, [None, None], where="自检 T7")
    tg.ensure_bars_as_of(TRADE_DAY, {})
    tg.ensure_bars_as_of(TRADE_DAY, {SYNTH_CODES[0]: []})
    ok = got1 == got2 == got3 == TRADE_DAY
    return ok, [
        "决策日当天的数据（==T）不算越界：%s" % (got1 == TRADE_DAY),
        "空清单 / 全 None / 空 K 线：均不报错，返回 %r / %r" % (got2, got3),
        "边界口径：T 当天（含）允许，T+1 起不允许",
    ]


def check_t8(ctx):
    """★验收（模拟盘）：人为构造引用 T+1 数据的决策 → FutureDataError。"""
    # 对照：未改动的主库副本上，同样的调用必须平安无事
    conn0 = ctx.connect(ctx.pristine_db)
    try:
        plans0 = sim_core._load_plans(conn0, None)
        try:
            sim_core._replay(conn0, plans0, ctx.cfg, None)
            control = "未改动副本：%d 份计划重放通过（对照正常）" % len(plans0)
        except tg.FutureDataError as exc:
            return False, ["对照就失败了（本批不该动到既有数据）：%s" % exc]
    finally:
        conn0.close()

    conn = ctx.connect(ctx.tamper_db)
    try:
        row = conn.execute(
            "SELECT plan_id, trade_date, signal_run_id FROM portfolio_run "
            "ORDER BY trade_date DESC, plan_id DESC LIMIT 1").fetchone()
        if row is None:
            return False, ["库内没有任何计划，无法构造探针"]
        t, rid = str(row["trade_date"]), str(row["signal_run_id"])
        future = _next_open_day(conn, t)
        if not future:
            return False, ["交易日历里找不到 %s 的下一个开市日" % t]
        n = conn.execute("UPDATE signal_row SET trade_date = ? WHERE run_id = ?",
                         (future, rid)).rowcount
        conn.commit()
        plans = sim_core._load_plans(conn, None)
        raised = ""
        try:
            sim_core._replay(conn, plans, ctx.cfg, future)
            return False, ["引用 T+1 行情也没抛异常（不合格）"]
        except tg.FutureDataError as exc:
            raised = str(exc)
        ok = (row["plan_id"] in raised) and (future in raised)
        return ok, [
            control,
            "探针：把计划 %s（决策日 %s）引用的信号行情 %s 的 %d 行整体挪到 %s（T+1）"
            % (row["plan_id"], t, rid, n, future),
            "结果：FutureDataError —— %s" % raised[:200],
            "消息点名计划号与越界日：%s" % ok,
        ]
    finally:
        conn.close()


def check_t9(ctx):
    """★验收（回测）：两道切片防线同时短路，哨兵必须仍抛 FutureDataError。"""
    days = ctx.dates[:10]                    # 信号日
    hold = 5
    kwargs = dict(specs=ctx.specs, params_map=ctx.params_map, top_n=2,
                  hold_days=hold, source_label="synthetic", round_trip_fee=0.0016)

    # ① 正常路径：必须不抛（哨兵不能误伤）
    bt.backtest_over_bars(days, ctx.bars, **kwargs)

    # ② 把两道切片防线同时短路，逼决策真的拿到 T+1 的 K 线
    orig_hist = bt._history_as_of
    orig_slice = fl.slice_as_of
    bt._history_as_of = lambda day, bars: {c: list(v) for c, v in bars.items()}
    fl.slice_as_of = lambda bars, day: list(bars)
    raised = ""
    try:
        bt.backtest_over_bars(days, ctx.bars, **kwargs)
        return False, ["切片防线被短路后哨兵也没响（不合格）"]
    except tg.FutureDataError as exc:
        raised = str(exc)
    finally:
        bt._history_as_of = orig_hist
        fl.slice_as_of = orig_slice

    # ③ 恢复后必须回到正常（证明上面那次抛错确实是探针造成的）
    bt.backtest_over_bars(days, ctx.bars, **kwargs)
    from_guard = "回测决策窗口" in raised
    return from_guard, [
        "① 正常路径：%d 个信号日跑通，未抛异常（哨兵不误伤）" % len(days),
        "② 探针：fl.slice_as_of 与 bt._history_as_of 同时改成「原样返回」",
        "   → FutureDataError —— %s" % raised[:200],
        "③ 恢复两道防线后重跑：正常返回",
        "报错来自第二道关卡（消息含「回测决策窗口」）：%s" % from_guard,
        "这道哨兵与切片器互为冗余：切片器被改坏时，它是唯一的最后一道门",
    ]


def check_t10(ctx):
    """不误伤现状 + 同版本可复现：哨兵不改变重放结果，重放两次逐分一致。

    2026-10-27 口径调整：模拟层升到 simulation-0.4.0（T+1 可成交性 + 先卖后买），
    库内最近一次 run 是 0.3.0 的旧口径，**逐分比对必然不一致**。这不是哨兵误伤，
    而是版本升级改变了重放结果。所以本判据分两段：
      · 同一版本重放两次 → 终态数字与指纹必须逐分一致（确定性）；
      · 库内最近 run 若与当前版本相同 → 还要与库内逐分一致；
        版本不同 → 只报告差异（旧 run 保留作历史），不判失败。
    """
    row = None
    conn = ctx.connect(ctx.pristine_db)
    try:
        row = conn.execute(
            "SELECT * FROM simulation_run ORDER BY created_at DESC, run_id DESC "
            "LIMIT 1").fetchone()
        if row is None:
            return False, ["库内没有 simulation_run 记录，无法做原地比对"]
        # 决策入口哨兵对**全部现有计划**必须全过（不误伤真实数据）
        plans = sim_core._load_plans(conn, None)
        sim_core._guard_plan_as_of(conn, plans)
        sim1 = sim_core._replay(conn, plans, ctx.cfg, str(row["end_date"]))
        sim2 = sim_core._replay(conn, plans, ctx.cfg, str(row["end_date"]))
        fp1 = sim_core._fingerprint(sim1)
        fp2 = sim_core._fingerprint(sim2)
        same_version = str(row["simulation_version"]) == str(sim_core.SIMULATION_VERSION)
        pairs = [("start_date", str(row["start_date"]), sim1["start_date"]),
                 ("end_date", str(row["end_date"]), sim1["end_date"]),
                 ("initial_cash", round(float(row["initial_cash"]), 2),
                  round(sim1["initial_cash"], 2)),
                 ("trade_count", int(row["trade_count"]), int(sim1["trade_count"])),
                 ("end_cash", round(float(row["end_cash"]), 2), round(sim1["end_cash"], 2)),
                 ("total_value", round(float(row["total_value"]), 2),
                  round(sim1["total_value"], 2)),
                 ("max_drawdown", round(float(row["max_drawdown"]), 6),
                  round(sim1["max_drawdown"], 6)),
                 ("fingerprint", str(row["fingerprint"]), fp1)]
    finally:
        conn.close()
    det_pairs = [("fingerprint", fp1, fp2),
                 ("trade_count", int(sim1["trade_count"]), int(sim2["trade_count"])),
                 ("end_cash", round(float(sim1["end_cash"]), 2),
                  round(sim2["end_cash"], 2)),
                 ("total_value", round(float(sim1["total_value"]), 2),
                  round(sim2["total_value"], 2))]
    det = [(k, a, b) for k, a, b in det_pairs if a != b]
    diff = [(k, a, b) for k, a, b in pairs if a != b] if same_version else []
    ok = (not det) and (not diff)
    details = [
        "库内最近一次运行：%s（%s ~ %s，版本 %s；当前 %s）"
        % (row["run_id"], row["start_date"], row["end_date"],
           row["simulation_version"], sim_core.SIMULATION_VERSION),
        "原地重放：%d 份计划、%d 笔成交" % (sim1["plan_count"], sim1["trade_count"]),
        "决策入口哨兵对全部现有计划：全过（未误伤）",
        "同版本重放两次：%s" % ("终态数字与指纹逐分一致" if not det
                              else "；".join("%s 第一次 %s ≠ 第二次 %s" % d for d in det)),
    ]
    if same_version:
        details.append("与库内 run 逐项比对：%s" % (
            "全部一致（含内容指纹）" if not diff
            else "；".join("%s 库内 %s ≠ 重放 %s" % d for d in diff)))
    else:
        details.append("与库内 run 版本不同，不做逐分比对（旧 run 保留作历史）；"
                       "差异项数 %d（不判失败）" % len(
                           [(k, a, b) for k, a, b in pairs if a != b]))
    return ok, details


def check_t11(ctx):
    """取舍如实：ensure_bars_as_of 只比较每只票最后一根 K 线。"""
    code = SYNTH_CODES[0]
    # 最后一根 ≤T，但中间藏了一根 T+1 —— 已知取舍：这种乱序数据它不负责发现
    sneaky = {code: [fl.Bar("2026-10-08", 9, 9, 9, 9, 0, 0),
                     fl.Bar(TRADE_DAY, 1, 1, 1, 1, 0, 0)]}
    tg.ensure_bars_as_of(TRADE_DAY, sneaky, where="自检 T11")     # 不抛（取舍）
    # 而「最后一根是 T+1」这种正常越界必须抛
    caught = False
    try:
        tg.ensure_bars_as_of(TRADE_DAY, {code: [fl.Bar(TRADE_DAY, 1, 1, 1, 1, 0, 0),
                                                fl.Bar("2026-10-08", 9, 9, 9, 9, 0, 0)]},
                             where="自检 T11")
    except tg.FutureDataError:
        caught = True
    doc = tg.ensure_bars_as_of.__doc__ or ""
    declared = ("最后一根" in doc) and ("升序" in doc)
    ok = caught and declared
    return ok, [
        "乱序数据（中间藏 T+1、最后一根 ≤T）：不抛——**这是已知取舍，不是漏检**",
        "正常越界（最后一根 = T+1）：已拦下",
        "函数注释里写明了「只比最后一根 / 依赖 K 线升序」：%s" % declared,
        "取舍原因：回测本就每天对全部票切一次片，再全量扫日期会让每日常规开销翻倍",
        "这个洞由第二层 sweep 逐根全量补上（Q8；见 T13 / T14 与 qs.py timing-sweep）",
    ]


def check_t12(ctx):
    """命令行冒烟：qs.py help 退出码 0，且清单里有 timing-selfcheck。"""
    proc = subprocess.run([sys.executable, QS_PY, "help"], cwd=PROJECT_ROOT,
                          capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=120)
    out = (proc.stdout or "") + (proc.stderr or "")
    ok = proc.returncode == 0 and "timing-selfcheck" in out
    return ok, [
        "qs.py help → 退出码 %d" % proc.returncode,
        "清单里含 timing-selfcheck：%s" % ("timing-selfcheck" in out),
    ]


def check_t13(ctx):
    """★验收（Q8）：乱序夹带 T+1 —— 第一层漏，第二层逐根必须抓住。"""
    code = SYNTH_CODES[0]
    order = ["2026-09-28", "2026-10-08", TRADE_DAY]      # 中间夹一根 T+1，最后一根是 T
    sneaky = {code: [fl.Bar(d, 1, 1, 1, 1, 0, 0) for d in order]}

    # ① 第一层 runtime：只看每只票**最后一根** —— 这一根是 T，所以它不抛（已知取舍）
    leaked = True
    try:
        tg.ensure_bars_as_of(TRADE_DAY, sneaky, where="自检 T13")
        runtime_msg = "不抛（符合取舍：最后一根是 %s，它不往中间看）" % TRADE_DAY
    except tg.FutureDataError as exc:                     # pragma: no cover - 若真变了会 FAIL
        leaked = False
        runtime_msg = "**抛了**（逐根全量了？那 T11 与函数注释的取舍说明要同步改）：%s" % str(exc)[:90]

    # ② 第二层 sweep：**逐根全量** —— 中间那根 T+1 必须被挑出来
    n_bars, bad_bars = tg.sweep_bars_as_of(TRADE_DAY, sneaky, where="自检 T13")
    n_dates, bad_dates = tg.sweep_dates_as_of(TRADE_DAY, order, where="自检 T13")
    caught = (n_bars == 3 and len(bad_bars) == 1 and "2026-10-08" in bad_bars[0]
              and n_dates == 3 and len(bad_dates) == 1 and "2026-10-08" in bad_dates[0])

    # ③ 第二层对**干净**的输入不许误报（逐根扫更要防误伤）
    n_ok, bad_ok = tg.sweep_bars_as_of(TRADE_DAY,
                                       {code: [fl.Bar("2026-09-28", 1, 1, 1, 1, 0, 0),
                                               fl.Bar(TRADE_DAY, 1, 1, 1, 1, 0, 0)]},
                                       where="自检 T13")
    no_false_alarm = (n_ok == 2 and not bad_ok)

    ok = leaked and caught and no_false_alarm
    return ok, [
        "输入：%s 的 K 线 = %s（最后一根 ≤T，中间夹了一根 T+1）" % (code, order),
        "① 第一层 runtime.ensure_bars_as_of：%s" % runtime_msg,
        "   → 这是 T11 已钉住的**已知取舍**，不是本次新引入的问题；Q8 加第二层就是来补它",
        "② 第二层 sweep_bars_as_of：比对 %d 根，报出 %d 条越界 → %s"
        % (n_bars, len(bad_bars), (bad_bars or ["（**没抓到**）"])[0][:100]),
        "   同输入 sweep_dates_as_of：比对 %d 条，报出 %d 条越界" % (n_dates, len(bad_dates)),
        "③ 干净输入（全 ≤T）：比对 %d 根、误报 %d 条 —— 逐根扫不误伤" % (n_ok, len(bad_ok)),
        "两层分工成立：第一层快而漏、第二层慢而全，合起来才叫「不漏」",
    ]


def check_t14(ctx):
    """★验收（Q8）：真库副本注入乱序夹带 → timing-sweep 报违规并留痕；留痕 append-only。"""
    from quant.core import timing_cli as tcli

    db = os.path.join(ctx.run_dir, "timing_sweep.db")
    shutil.copy2(REAL_DB, db)                    # 再复制一份，专供本次探针
    conn = ctx.connect(db)
    try:
        tg.init_log_schema(conn)
        before = int(conn.execute(
            "SELECT COUNT(*) AS c FROM timing_guard_log").fetchone()["c"])

        # 对照：未注入时，巡检必须全过（否则说明主库本身就脏，与本批无关）
        clean = tcli.run_sweep(conn, quiet=True)
        if not clean["passed"]:
            return False, ["对照巡检就有违规（不该动到既有数据）：%s"
                           % clean["violations"][:3]]

        # 真注入：挑一份信号运行，往它名下的行情快照塞一根**晚于决策日**的 K 线
        row = conn.execute(
            "SELECT run_id, trade_date FROM signal_run ORDER BY trade_date DESC LIMIT 1"
        ).fetchone()
        rid, decision = str(row["run_id"]), str(row["trade_date"])
        sneaky_day = _next_open_day(conn, decision)
        if not sneaky_day:
            return False, ["交易日历里找不到 %s 的下一个开市日" % decision]
        conn.execute(
            "INSERT INTO signal_quote (trade_date, code, name, open, high, low, close, "
            "run_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (sneaky_day, "999999", "自检注入", 1.0, 1.0, 1.0, 1.0, rid,
             "selftest", tg.now_iso_utc()))
        conn.commit()

        dirty = tcli.run_sweep(conn, quiet=True)
        hit = any(sneaky_day in v for v in dirty["violations"])
        after = int(conn.execute(
            "SELECT COUNT(*) AS c FROM timing_guard_log").fetchone()["c"])
        last = conn.execute(
            "SELECT * FROM timing_guard_log WHERE layer = ? ORDER BY seq DESC LIMIT 1",
            (tg.LAYER_SWEEP,)).fetchone()

        # 留痕纪律：层名校验（写假层名要被拒）
        bad_layer = ""
        try:
            tg.log_check(conn, "骗人的层名", "自检 T14")
        except ValueError as exc:
            bad_layer = str(exc)[:80]
    finally:
        conn.close()

    # 留痕 append-only：全仓只有一处写留痕表，且没有任何改/删语句
    # （针脚同样两截拼接，防止本文件自己被扫成第二处）
    needle_ins = "INSERT INTO " + "timing_guard_log"
    needle_del = "DELETE FROM " + "timing_guard_log"
    needle_upd = "UPDATE " + "timing_guard_log"
    hits = {"insert": [], "delete": [], "update": []}
    for root, dirs, files in os.walk(PROJECT_ROOT):
        dirs[:] = [d for d in dirs if d not in SCAN_SKIP_DIRS]
        for fn in files:
            if not fn.endswith(".py"):
                continue
            path = os.path.join(root, fn)
            try:
                text = _read(path)
            except OSError:
                continue
            rel = os.path.relpath(path, PROJECT_ROOT)
            for key, nd in (("insert", needle_ins), ("delete", needle_del),
                            ("update", needle_upd)):
                if nd in text:
                    hits[key].append(rel)

    ok = (clean["passed"] and not dirty["passed"] and hit
          and after == before + 2 and last is not None
          and int(last["passed"]) == 0 and int(last["violations"]) >= 1
          and str(last["scope"]) == "全库行情快照逐根巡检"
          and bool(bad_layer)
          and len(hits["insert"]) == 1 and not hits["delete"] and not hits["update"])
    return ok, [
        "库副本：%s（真库复制，探针只在副本上改，绝不碰主库）" % os.path.basename(db),
        "对照（未注入）：巡检全过，逐根比对 %d 根 / %d 个决策日"
        % (clean["checked_bars"], clean["decision_days"]),
        "探针：给运行 %s（决策日 %s）注入一根 %s 的行情快照 —— 决策当时看不到的数据"
        % (rid, decision, sneaky_day),
        "注入后巡检：passed=%s，报出越界 %d 条%s"
        % (dirty["passed"], len(dirty["violations"]),
           "（点名了 %s ✅）" % sneaky_day if hit else "（**没抓到注入的那根**）"),
        "留痕：%d → %d 条（对照 1 + 注入后 1）；最新一条 layer=%s scope=%s passed=%d violations=%d"
        % (before, after, last["layer"], last["scope"], int(last["passed"]),
           int(last["violations"])),
        "层名校验：写假层名被 ValueError 拒掉 —— %s" % bad_layer,
        "append-only：全仓写留痕表处 %d（应恰好 1，即 timing_guard.log_check）· "
        "DELETE %d · UPDATE %d" % (len(hits["insert"]), len(hits["delete"]),
                                   len(hits["update"])),
        "「留痕」不是口号：这两行就是第二层事后能自证的凭据",
    ]


# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="verify_timing_guard.py",
                                description="时序哨兵自检（as-of 契约）")
    p.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work_timing"))
    p.add_argument("--report",
                   default=os.path.join(_HERE, "verify_timing_guard_report.txt"))
    args = p.parse_args(argv)

    checker = Checker()
    print("量化系统 · 时序哨兵自检 timing-0.2.0（Q8：两层守卫）")
    print("契约：%s" % tg.CONTRACT)
    try:
        ctx = Context(os.path.abspath(args.run_dir))
    except Exception as exc:                           # noqa: BLE001
        print("自检环境准备失败：%s: %s" % (type(exc).__name__, exc))
        return 1
    for note in ctx.notes:
        print("说明：%s" % note)

    checker.run("T1", "契约同源：docs 原文 == timing_guard.CONTRACT", lambda: check_t1(ctx))
    checker.run("T2", "契约文档并列了「契约 vs 现状」", lambda: check_t2(ctx))
    checker.run("T3", "正例：≤T 的日期清单不抛，返回决策日", lambda: check_t3(ctx))
    checker.run("T4", "异常类唯一 + 三处入口引用同一个对象", lambda: check_t4(ctx))
    checker.run("T5", "反例：混入 T+1 → FutureDataError", lambda: check_t5(ctx))
    checker.run("T6", "ensure_bars_as_of 正例 / 反例", lambda: check_t6(ctx))
    checker.run("T7", "边界：==T 合法、空清单不报错", lambda: check_t7(ctx))
    checker.run("T8", "★验收：引用 T+1 数据的模拟盘决策 → FutureDataError",
                lambda: check_t8(ctx))
    checker.run("T9", "★验收：切片防线全短路，哨兵仍拦下 T+1 决策",
                lambda: check_t9(ctx))
    checker.run("T10", "不误伤现状：真库原地重放，数字与指纹逐分一致",
                lambda: check_t10(ctx))
    checker.run("T11", "取舍如实：只比最后一根 K 线（注释已写明）",
                lambda: check_t11(ctx))
    checker.run("T12", "命令行冒烟：qs.py help 里有 timing-selfcheck",
                lambda: check_t12(ctx))
    checker.run("T13", "★验收（Q8）：乱序夹带 —— 第一层漏、第二层逐根抓",
                lambda: check_t13(ctx))
    checker.run("T14", "★验收（Q8）：注入乱序夹带 → 巡检报违规留痕；留痕 append-only",
                lambda: check_t14(ctx))

    ok = checker.summary()
    print("")
    print("完整报告：%s" % args.report)
    try:
        with open(args.report, "w", encoding="utf-8") as fh:
            fh.write("量化系统 · 时序哨兵自检 timing-0.2.0（Q8：两层守卫）\n")
            fh.write("契约：%s\n" % tg.CONTRACT)
            fh.write("结论：%s\n" % ("全部通过" if ok else "有未通过项"))
            fh.write("PASS %d\nFAIL %d\n" % (len(checker.passed), len(checker.failed)))
            if checker.failed:
                fh.write("未通过：%s\n" % "、".join(checker.failed))
    except OSError:
        pass
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
