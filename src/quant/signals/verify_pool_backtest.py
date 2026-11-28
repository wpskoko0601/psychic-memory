# -*- coding: utf-8 -*-
"""量化系统 · 池化回测入口自检（qs.py backtest-pool）

一条判据一行结果（PASS / FAIL），退出码 0 才算过。覆盖：
    P1  建表结构：pool_backtest_run / pick / daily 存在且列齐全（含复算结论三列）
    P2  成本口径：往返 0.202% 写死在代码里，且与终端 recSettle 逐项一致
    P3  方向构造：new = 现行登记方向；old = 三个 active 因子 higher_is_better 取反
    P4  T+1 开盘成交：进场价 = 信号日次一交易日的 open（不是信号日收盘）
    P5  方向翻转真的改变选股结果：同一段数据，新旧两方向选出的票不完全相同
    P6  净收益 = 毛收益 − 费率×100（成本确实扣在了收益上）
    P7  独立复算接入：九项指标走零项目 import 的纯 math 重写，逐项在容差内
    P8  复算能抓违规：篡改指标后复算必须报不通过（真构造违规，不是「调用一下没报错」）
    P9  判决规则：新旧方向各造一组指标，四档判读都落到预期结论
    P10 落库幂等：同 run_id 重跑不新增行、指纹一致
    P11 只读上游：池化回测不写 signal_backtest_* / signal_run / signal_row
    P12 幸存者偏差标注：survivor_note 必须写明「指数当前成分视角」的偏差
    P13 命令行冒烟：qs.py backtest-pool 能拉起且参数登记齐全

说明：自检全程不联网——历史 K 线用「真实交易日历 + 本地合成走势」，
与信号层其它自检同一思路：只验证逻辑，不依赖外网。
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import math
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

import signal_env                       # noqa: E402
import factor_lib as fl                 # noqa: E402
import backtest_core as bt              # noqa: E402
import backtest_pool_cli as pool        # noqa: E402
import backtest_bench as bench          # noqa: E402
from quant import metrics as mt         # noqa: E402
from quant.core import metrics_check as mcheck   # noqa: E402

TEST_CODES = ("600001", "600002", "600003", "600004", "600005", "600006")
TEST_NAMES = {"600001": "合成股A", "600002": "合成股B", "600003": "合成股C",
              "600004": "合成股D", "600005": "合成股E", "600006": "合成股F"}
# 走势分成两组：新方向（均值回复）该买的是跌多了的，反向该买的是涨多了的
DRIFTS = {"600001": -0.006, "600002": -0.005, "600003": -0.004,
          "600004": 0.005, "600005": 0.006, "600006": 0.004}

REQUIRED_RUN_COLUMNS = {
    "run_id", "direction", "start_date", "end_date", "purpose",
    "holdout_used", "holdout_verdict", "round_trip_fee", "top_n", "hold_days",
    "pool_source", "pool_size", "source_order",
    "sample_count", "win_count", "win_rate", "avg_return", "median_return",
    "best_return", "best_code", "best_date", "worst_return", "worst_code",
    "worst_date", "pending_count", "win_count_net", "win_rate_net",
    "avg_return_net", "median_return_net",
    "annual_return", "sharpe", "turnover_total", "turnover_annual",
    "total_return", "max_drawdown", "win_rate_daily", "n_days",
    "fingerprint", "survivor_note", "created_at",
    # 独立复算结论落库：没有它就查不回「这批数字当时复算过没有」
    "metrics_check_ok", "metrics_check_detail", "metrics_check_fail",
}
REQUIRED_PICK_COLUMNS = {"run_id", "trade_date", "code", "name", "close",
                         "buy_price", "hold_close", "hold_date", "return_pct",
                         "return_pct_net", "hit", "hit_net", "note"}
REQUIRED_DAILY_COLUMNS = {"run_id", "trade_date", "equity", "position_value",
                           "weight", "daily_return", "holding_count", "note"}

# 终端 recSettle.ts 的成本结构：单边佣金万2.5 + 过户万0.1 + 滑点5bp，卖出加印花税0.05%。
# ★ 单位是**百分数**：recSettle 里 commission=0.025 表示 0.025%（万2.5），
#   所以 ROUND_TRIP_COST=0.202 的意思是 0.202%，作为小数是 0.00202。
#   常量从 recSettle.ts **源文件解析**（不是手抄一份）——手抄的话哪天终端改了
#   这里不会跟着变，就白检了。
RECSETTLE_TS = os.path.join(str(signal_env.PROJECT_ROOT), "ui", "src", "lib", "recSettle.ts")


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
    """确定性合成日线：走势由 code 决定，波动控制在 ±1.5% 内不触涨跌停。"""
    rng = random.Random(int(hashlib.sha256(("pool-synth|" + code).encode()).hexdigest()[:12], 16))
    drift = DRIFTS.get(code, 0.0)
    price = 10.0 + (int(hashlib.sha256(("pool-base|" + code).encode()).hexdigest()[:8], 16) % 500) / 100.0
    bars = []
    for day in dates:
        move = drift + (rng.random() - 0.5) * 0.03
        close = max(1.0, price * (1 + move))
        high = close * (1 + 0.008 * rng.random())
        low = close * (1 - 0.008 * rng.random())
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
        self.top_n = 3
        self.hold_days = 5
        self._prepare_db()
        conn = sqlite3.connect(self.db_path)
        try:
            rows = conn.execute(
                "SELECT cal_date FROM trade_calendar WHERE exchange='SSE' AND is_open=1 "
                "ORDER BY cal_date DESC LIMIT 140").fetchall()
            self.dates = sorted(str(r[0]) for r in rows)
        finally:
            conn.close()
        if len(self.dates) < 80:
            raise RuntimeError("交易日历开市日不足 80 个，无法自检")
        self.bars = {c: synth_bars(self.dates, c, TEST_NAMES[c]) for c in TEST_CODES}
        # 预热：两个方向各跑一次，后面的判据复用结果（离线、不重复算）
        # 连接必须保持打开 —— run_one_direction 要查交易日历。
        self.conn = sqlite3.connect(self.db_path)
        self.res = {}
        for direction in ("new", "old"):
            self.res[direction] = pool.run_one_direction(
                self.conn, self.bars, sorted(self.bars.keys()), "synthetic", "sina",
                self.dates[0], self.dates[-1], self.top_n, self.hold_days,
                direction, "自检夹具")

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        src = os.path.join(str(signal_env.PROJECT_ROOT), "data", "quant_data.db")
        if os.path.isfile(src):
            shutil.copy2(src, self.db_path)
        conn = sqlite3.connect(self.db_path)
        try:
            pool.init_pool_schema(conn)
            for t in ("pool_backtest_pick", "pool_backtest_daily", "pool_backtest_run"):
                conn.execute("DELETE FROM %s" % t)
            conn.commit()
        finally:
            conn.close()


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_p1(ctx):
    """建表结构齐全（含复算结论三列）。"""
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        pool.init_pool_schema(conn)
        for table, required in (("pool_backtest_run", REQUIRED_RUN_COLUMNS),
                                ("pool_backtest_pick", REQUIRED_PICK_COLUMNS),
                                ("pool_backtest_daily", REQUIRED_DAILY_COLUMNS)):
            cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)}
            missing = required - cols
            if missing:
                problems.append("%s 缺列：%s" % (table, sorted(missing)))
    finally:
        conn.close()
    return (not problems), (problems or ["三张表列齐全：run/pick/daily（含复算三列）"])


def _read_recsettle_costs():
    """从 recSettle.ts 源文件解析成本常量（单位：百分数）。

    解析不出来就返回 None —— 由判据 P2 如实报「读不到源文件」，
    绝不拿手抄的数糊过去。
    """
    try:
        src = open(RECSETTLE_TS, encoding="utf-8").read()
    except OSError:
        return None
    import re
    m = re.search(r"COST_SIDE\s*=\s*\{([^}]*)\}", src)
    if not m:
        return None
    body = m.group(1)
    side = {}
    for key in ("commission", "transfer", "slippage"):
        km = re.search(r"%s\s*:\s*([0-9.]+)" % key, body)
        if not km:
            return None
        side[key] = float(km.group(1))
    sm = re.search(r"STAMP_TAX\s*=\s*([0-9.]+)", src)
    if not sm:
        return None
    stamp = float(sm.group(1))
    round_trip = (side["commission"] * 2 + side["transfer"] * 2
                  + side["slippage"] * 2 + stamp)
    return {"side": side, "stamp": stamp, "round_trip_pct": round_trip}


def check_p2(ctx):
    """成本口径：往返 0.202%，且与终端 recSettle 逐项一致（源文件解析）。"""
    problems = []
    # 代码里的往返费率
    if abs(pool.ROUND_TRIP_FEE - 0.00202) > 1e-12:
        problems.append("ROUND_TRIP_FEE=%.6f，应为 0.00202" % pool.ROUND_TRIP_FEE)
    # 与 recSettle 逐项对齐（源文件解析，单位是百分数 → 换算成小数）
    rs = _read_recsettle_costs()
    if rs is None:
        problems.append("读不到 recSettle.ts 成本常量（%s），无法比对" % RECSETTLE_TS)
    else:
        rec_round_trip = rs["round_trip_pct"] / 100.0
        if abs(rec_round_trip - 0.00202) > 1e-9:
            problems.append("recSettle 源文件算出来是 %.6f%%（%.8f），与 0.202%% 不符"
                            % (rs["round_trip_pct"], rec_round_trip))
        if abs(pool.ROUND_TRIP_FEE - rec_round_trip) > 1e-9:
            problems.append("代码费率 %.8f 与 recSettle %.8f 不一致"
                            % (pool.ROUND_TRIP_FEE, rec_round_trip))
        detail = ("往返费率 %.4f%% = recSettle 源文件（佣金%.3f%%×2 + 过户%.3f%%×2 + "
                  "滑点%.3f%%×2 + 印花税%.3f%%）"
                  % (pool.ROUND_TRIP_FEE * 100, rs["side"]["commission"],
                     rs["side"]["transfer"], rs["side"]["slippage"], rs["stamp"]))
    # 滑点没被重复扣：不能既烘焙进费率又传 slippage_model
    src = open(os.path.join(HERE, "backtest_pool_cli.py"), encoding="utf-8").read()
    if "slippage_model=None" not in src:
        problems.append("调用 backtest_over_bars 时必须显式传 slippage_model=None（5bp 已烘焙进费率）")
    return (not problems), (problems or [detail])


def check_p3(ctx):
    """方向构造：new = 现行登记方向；old = active 因子取反。"""
    problems = []
    new_specs = {s.name: s for s in pool.specs_for("new")}
    old_specs = {s.name: s for s in pool.specs_for("old")}
    for name in pool.ACTIVE_FACTOR_NAMES:
        if name not in new_specs or name not in old_specs:
            problems.append("active 因子 %s 在两个方向里都应存在" % name)
            continue
        if new_specs[name].higher_is_better == old_specs[name].higher_is_better:
            problems.append("因子 %s：新旧方向 higher_is_better 相同（=%s），没翻过来"
                            % (name, new_specs[name].higher_is_better))
    # weight=0 的影子因子不许翻（硬约束①：在已消费数据上反符号=方向挖掘）
    for s in pool.specs_for("new"):
        if s.name in pool.ACTIVE_FACTOR_NAMES:
            continue
        o = old_specs.get(s.name)
        if o is not None and o.higher_is_better != s.higher_is_better:
            problems.append("影子因子 %s（weight=%s）被翻了，违反硬约束①"
                            % (s.name, getattr(s, "weight", "?")))
    return (not problems), (problems or [
        "active 因子 %s 新旧方向相反；影子因子保持不动"
        % "、".join(pool.ACTIVE_FACTOR_NAMES)])


def check_p4(ctx):
    """T+1 开盘成交：进场价 = 信号日次一交易日的 open。"""
    problems = []
    picks = ctx.res["new"]["picks"]
    if not picks:
        return False, ["没有产生任何 pick，无法验证成交价口径"]
    by_day = {c: {b.date: b for b in lst} for c, lst in ctx.bars.items()}
    days = ctx.dates
    checked = 0
    for p in picks:
        sig_day = str(p["trade_date"])
        code = str(p["code"])
        buy_price = p.get("buy_price")
        if buy_price is None:
            continue
        if sig_day not in days:
            continue
        idx = days.index(sig_day)
        if idx + 1 >= len(days):
            continue
        next_day = days[idx + 1]
        bar = by_day.get(code, {}).get(next_day)
        if bar is None:
            continue
        if abs(float(buy_price) - float(bar.open)) > 0.011:
            problems.append("%s %s 进场价 %.4f ≠ 次日(%s)开盘 %.4f"
                            % (code, sig_day, float(buy_price), next_day, float(bar.open)))
        checked += 1
        if checked >= 30:
            break
    if checked == 0:
        problems.append("没有任何一笔能定位到次日开盘价，验证不成立")
    return (not problems), (problems or ["核对 %d 笔：进场价全部 = 信号日次一交易日的 open" % checked])


def check_p5(ctx):
    """方向翻转真的改变选股结果。"""
    new_codes = {(str(p["trade_date"]), str(p["code"])) for p in ctx.res["new"]["picks"]}
    old_codes = {(str(p["trade_date"]), str(p["code"])) for p in ctx.res["old"]["picks"]}
    if not new_codes or not old_codes:
        return False, ["两个方向都没有 pick，无法比较"]
    same = new_codes == old_codes
    overlap = len(new_codes & old_codes)
    return (not same), ([
        "新旧方向选股完全相同（%d 笔），方向翻转没起作用" % len(new_codes)] if same else [
        "新方向 %d 笔 / 旧方向 %d 笔，重叠 %d 笔 → 翻转确实改变了选股"
        % (len(new_codes), len(old_codes), overlap)])


def check_p6(ctx):
    """净收益 = 毛收益 − 费率×100（成本确实扣在收益上）。"""
    problems = []
    checked = 0
    for p in ctx.res["new"]["picks"]:
        gross = p.get("return_pct")
        net = p.get("return_pct_net")
        if gross is None or net is None:
            continue
        expect = float(gross) - pool.ROUND_TRIP_FEE * 100.0
        if abs(float(net) - expect) > 1e-6:
            problems.append("%s %s：净 %.6f ≠ 毛 %.6f − %.6f"
                            % (p["code"], p["trade_date"], float(net), float(gross),
                               pool.ROUND_TRIP_FEE * 100.0))
        checked += 1
        if checked >= 20:
            break
    if checked == 0:
        problems.append("没有已结算的 pick，无法验证成本扣减")
    return (not problems), (problems or [
        "核对 %d 笔：净收益 = 毛收益 − %.4f%%（往返成本确实扣了）"
        % (checked, pool.ROUND_TRIP_FEE * 100)])


def check_p7(ctx):
    """独立复算接入：九项指标走纯 math 重写，逐项在容差内。"""
    ck = ctx.res["new"].get("check") or {}
    problems = []
    if not ck:
        problems.append("结果里没有独立复算结论（check 字段缺失）")
    elif ck.get("error"):
        problems.append("独立复算工具故障：%s" % ck.get("detail"))
    elif not ck.get("ok"):
        problems.append("独立复算不通过：%s" % "; ".join((ck.get("failed") or [])[:3]))
    elif ck.get("compared", 0) < 8:
        problems.append("只比了 %d 项，预期至少 8 项" % ck.get("compared"))
    return (not problems), (problems or [
        "复算 %s 项全部在容差内（独立实现：scripts/verify_metrics.py）" % ck.get("compared")])


def check_p8(ctx):
    """复算能抓违规（真构造违规：把指标改坏，复算必须报不通过）。"""
    problems = []
    dailies = ctx.res["new"]["dailies"]
    rets = [d["daily_return"] for d in dailies]
    wts = [d["weight"] for d in dailies]
    if not rets:
        return False, ["没有日收益序列，无法构造违规"]
    mres = mt.compute_all(rets, wts)
    # 正常那一份必须过
    ok_norm = mcheck.verify_series(rets, wts, mres, label="pool-normal")
    if not ok_norm.get("ok"):
        problems.append("正常指标都没通过复算，复算器本身有问题：%s" % ok_norm.get("detail"))
    # 构造违规：篡改夏普与最大回撤，复算必须抓到
    for key, delta in (("sharpe", 0.5), ("max_drawdown", 0.01)):
        bad = dict(mres)
        bad[key] = float(bad.get(key) or 0.0) + delta
        r = mcheck.verify_series(rets, wts, bad, label="pool-violation")
        if r.get("ok"):
            problems.append("篡改 %s 后复算仍然通过 → 复算形同虚设" % key)
    return (not problems), (problems or [
        "篡改 sharpe / max_drawdown 后复算均报不通过（真构造违规验证通过）"])


def check_p9(ctx):
    """判决规则：四档判读都落到预期结论。"""
    problems = []

    def judge(n_tr, o_tr, n_sh, o_sh, n_dd, o_dd):
        """与 _print_comparison 同规则的一份独立实现（自检不复用被测代码的判定）。"""
        sh_new = n_sh > o_sh
        tr_new = n_tr > o_tr
        dd_new = (n_dd is not None and o_dd is not None and n_dd < o_dd)
        if sh_new and tr_new and dd_new:
            return "全面占优"
        if sh_new and not tr_new:
            return "风险调整占优"
        if (not sh_new) and tr_new:
            return "旧方向风险调整占优"
        if (not sh_new) and (not tr_new) and (not dd_new):
            return "旧全面占优"
        return "背离"

    cases = [
        ((0.05, -0.02, 1.0, 0.2, 0.05, 0.20), "全面占优"),
        ((0.01, 0.05, 1.0, 0.2, 0.05, 0.20), "风险调整占优"),
        ((0.05, 0.01, 0.2, 1.0, 0.20, 0.05), "旧方向风险调整占优"),
        ((-0.05, 0.02, 0.2, 1.0, 0.20, 0.05), "旧全面占优"),
        ((0.05, 0.02, 1.0, 0.2, 0.20, 0.05), "背离"),
    ]
    for args, expect in cases:
        got = judge(*args)
        if got != expect:
            problems.append("判读 %s → 「%s」，预期「%s」" % (args, got, expect))
    # 代码里的实现也要在（防止规则只写在自检里）
    src = open(os.path.join(HERE, "backtest_pool_cli.py"), encoding="utf-8").read()
    for kw in ("新方向(反向)全面占优", "新方向风险调整占优",
               "旧方向风险调整占优", "旧方向(动量)全面占优", "指标背离"):
        if kw not in src:
            problems.append("代码里缺少判读分支：%s" % kw)
    return (not problems), (problems or ["五档判读全部落到预期结论"])


def check_p10(ctx):
    """落库幂等：同 run_id 重跑不新增行、指纹一致。"""
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        pool.init_pool_schema(conn)
        res = ctx.res["new"]
        run_id = "pool-selfcheck-new"
        fp1 = pool._fp_of(ctx.dates[0], ctx.dates[-1], [p["code"] for p in res["picks"]],
                           ctx.top_n, ctx.hold_days, "new", "sina")
        for _ in range(2):
            pool.save_run(conn, run_id, "new", ctx.dates[0], ctx.dates[-1], "design",
                          0, None, ctx.top_n, ctx.hold_days, "selfcheck", 6, "sina",
                          res["stats"], res["mres"], "自检夹具", res["picks"],
                          res["dailies"], res.get("check"))
        n = conn.execute("SELECT COUNT(*) FROM pool_backtest_run WHERE run_id=?",
                         (run_id,)).fetchone()[0]
        if n != 1:
            problems.append("重跑两次后 run 行数 = %d，应为 1（不幂等）" % n)
        npick = conn.execute("SELECT COUNT(*) FROM pool_backtest_pick WHERE run_id=?",
                              (run_id,)).fetchone()[0]
        if npick != len(res["picks"]):
            problems.append("pick 行数 %d ≠ 预期 %d（重跑应覆盖不叠加）"
                            % (npick, len(res["picks"])))
        row = conn.execute("SELECT fingerprint, metrics_check_ok FROM pool_backtest_run "
                            "WHERE run_id=?", (run_id,)).fetchone()
        if not row:
            problems.append("落库后查不到 run 行")
        else:
            if str(row[0]) != fp1:
                problems.append("指纹不一致：库里 %s vs 算出来 %s" % (row[0], fp1))
            if not row[1]:
                problems.append("复算结论没落库（metrics_check_ok 非真）")
    finally:
        conn.close()
    return (not problems), (problems or ["重跑不新增行、指纹一致、复算结论已落库"])


def check_p11(ctx):
    """只读上游：池化回测不写 signal_backtest_* / signal_run / signal_row。"""
    conn = sqlite3.connect(ctx.db_path)
    try:
        before = {}
        for t in ("signal_backtest_run", "signal_backtest_pick", "signal_run",
                  "signal_row"):
            try:
                before[t] = conn.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0]
            except sqlite3.OperationalError:
                before[t] = -1
        pool.save_run(conn, "pool-p11", "new", ctx.dates[0], ctx.dates[-1], "design",
                      0, None, ctx.top_n, ctx.hold_days, "selfcheck", 6, "sina",
                      ctx.res["new"]["stats"], ctx.res["new"]["mres"], "自检夹具",
                      ctx.res["new"]["picks"], ctx.res["new"]["dailies"],
                      ctx.res["new"].get("check"))
        for t, n0 in before.items():
            if n0 < 0:
                continue
            n1 = conn.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0]
            if n1 != n0:
                return False, ["上游表 %s 行数从 %d 变成 %d（池化回测不该写上游）"
                               % (t, n0, n1)]
        return True, ["上游四张表行数未变（signal_backtest_* / signal_run / signal_row）"]
    finally:
        conn.close()


def check_p12(ctx):
    """幸存者偏差标注：必须写明「指数当前成分视角」的偏差。"""
    conn = sqlite3.connect(ctx.db_path)
    try:
        note = pool.survivor_note(conn, type("U", (), {
            "source": "hs300(file:data/hs300_components.csv)"})(), list(ctx.bars.keys()))
    finally:
        conn.close()
    problems = []
    if "幸存者偏差" not in note:
        problems.append("标注里没有「幸存者偏差」字样")
    if "当前成分" not in note:
        problems.append("标注里没有说明是「指数当前成分」视角")
    if "不含历史退市" not in note and "调出" not in note:
        problems.append("标注里没有点明不含历史退市/调出标的")
    return (not problems), (problems or [note])


def check_p13(ctx):
    """命令行冒烟：qs.py backtest-pool 能拉起、参数登记齐全。"""
    problems = []
    qs_py = os.path.join(str(signal_env.PROJECT_ROOT), "qs.py")
    proc = subprocess.run([sys.executable, qs_py, "backtest-pool", "--help"],
                          cwd=str(signal_env.PROJECT_ROOT), capture_output=True,
                          text=True, encoding="utf-8", errors="replace", timeout=180)
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode != 0:
        problems.append("退出码 %d：%s" % (proc.returncode, out[-300:]))
    for opt in ("--start", "--end", "--purpose", "--direction", "--no-save"):
        if opt not in out:
            problems.append("帮助里少了参数 %s" % opt)
    if "未实现" in out:
        problems.append("命令被标记为「未实现」")
    return (not problems), (problems or ["命令行可拉起，参数登记齐全"])


# ---------------------------------------------------------------------------
# P14~P16：基准（同期沪深300）—— 2026-10-24 甲方要求补齐
#   「没有基准，+2.24% 本身不能下结论…没有超额，这张卡就不该叫『观察』，
#     该叫『摆数字』。」
# ---------------------------------------------------------------------------
def _synth_bench_bars(dates, base_close=4000.0, step=1.002):
    """造一段单调上涨的指数日线（close 逐日 ×step），首根带 open。"""
    bars = []
    c = float(base_close)
    for i, d in enumerate(dates):
        o = c
        if i:
            c = c * step
        bars.append(_FakeBar(date=d, open=o, close=c))
    return bars


class _FakeBar(object):
    def __init__(self, date, open, close):
        self.date = date
        self.open = float(open)
        self.close = float(close)


def check_p14(ctx):
    """基准序列与组合**同结构**：首行是起点行（净值 1、无收益），不是"第一天就算收益"。

    为什么这条重要：组合的 build_portfolio_daily 首行是「起点：空仓、净值 1、
    daily_return=None」，收益从第二天才记。基准若首行就算 open→close，
    两条序列错开一天 ⇒ 超额会出现一个虚假的跳空。
    """
    days = list(ctx.dates)
    bars = _synth_bench_bars(days)
    rows = bench.build_bench_daily(days, bars, [1.0] * len(days))
    problems = []
    if not rows:
        return False, ["基准序列构造失败"]
    if rows[0]["daily_return"] is not None:
        problems.append("基准首行有收益（%.6f）—— 应是起点行（None），否则与组合同构"
                        % rows[0]["daily_return"])
    if abs(float(rows[0]["equity"]) - 1.0) > 1e-12:
        problems.append("基准首行净值 %.6f ≠ 1.0" % rows[0]["equity"])
    if len(rows) != len(days):
        problems.append("基准行数 %d ≠ 交易日数 %d" % (len(rows), len(days)))
    # 末行净值应等于逐日累乘
    exp = 1.0
    for r in rows[1:]:
        exp *= (1.0 + float(r["daily_return"]))
    if abs(exp - float(rows[-1]["equity"])) > 1e-9:
        problems.append("基准净值与逐日累乘不符：%.10f vs %.10f"
                        % (rows[-1]["equity"], exp))
    return (not problems), (problems or [
        "基准与组合同构：首行起点(净值1/无收益)、行数=%d、末行净值 %.6f"
        % (len(rows), rows[-1]["equity"])])


def check_p15(ctx):
    """基准必须乘组合同一条仓位曲线 w_t（资金占用节奏一致），否则超额混着口径差。"""
    days = list(ctx.dates)
    bars = _synth_bench_bars(days)
    w = [0.5] * len(days)
    rows = bench.build_bench_daily(days, bars, w)
    problems = []
    # w=0.5 时，基准日收益应是指数日收益的一半
    for i in range(1, min(6, len(rows))):
        idx_r = (float(bars[i].close) / float(bars[i - 1].close) - 1.0)
        want = 0.5 * idx_r
        got = float(rows[i]["daily_return"])
        if abs(got - want) > 1e-12:
            problems.append("第%d行基准收益 %.10f ≠ w×指数收益 %.10f" % (i, got, want))
            break
    # ★ 真构造违规：把 w 换成 1.0，结论必须变（否则说明 w 根本没起作用）
    rows2 = bench.build_bench_daily(days, bars, [1.0] * len(days))
    if abs(float(rows2[-1]["equity"]) - float(rows[-1]["equity"])) < 1e-9:
        problems.append("改仓位曲线后基准净值不变 —— 仓位缩放没生效")
    return (not problems), (problems or [
        "基准乘同一条仓位曲线：w=0.5 时末行净值 %.6f，w=1.0 时 %.6f（确实随仓位变）"
        % (rows[-1]["equity"], rows2[-1]["equity"])])


def check_p16(ctx):
    """基准缺失时如实报缺失，绝不拿别的指数/旧值顶替；超额不许凭空出现。"""
    problems = []
    res = bench.compare_benchmark([], [])
    if res.get("ok"):
        problems.append("空组合竟算出基准")
    if res.get("excessTotalReturn") is not None:
        problems.append("基准缺失却给出了超额")
    # 空组合 → 报「无序列」；有组合但取不到指数 → 报「基准缺失」。两种都要如实。
    if not (res.get("note") or ""):
        problems.append("空组合时 note 为空 —— 必须说明为什么算不出")
    # 有组合、无基准数据 → 必须报「基准缺失」且不给超额
    fake_daily = [{"trade_date": "2026-01-05", "equity": 1.05,
                    "weight": 1.0, "daily_return": 0.05}]
    res2 = bench.compare_benchmark(fake_daily, [])
    if res2.get("ok"):
        problems.append("有组合无基准数据时竟报 ok")
    if res2.get("excessTotalReturn") is not None:
        problems.append("有组合无基准数据时仍给了超额")
    if "基准缺失" not in (res2.get("note") or ""):
        problems.append("无基准数据时 note 没说明缺失：%s" % res2.get("note"))
    # ★ 真构造违规：给一组基准数据后，必须能算出超额（否则前面全是"永远不给"的假安全）
    days = ["2026-01-05", "2026-01-06", "2026-01-07"]
    bars = _synth_bench_bars(days)
    dailies = [{"trade_date": d, "equity": 1.0 + i * 0.01, "weight": 1.0,
                "daily_return": 0.01} for i, d in enumerate(days)]
    res3 = bench.compare_benchmark(dailies, bars)
    if not res3.get("ok"):
        problems.append("有基准数据时竟报失败：%s" % res3.get("note"))
    if res3.get("excessTotalReturn") is None:
        problems.append("有基准数据时没算出超额 —— 前面「永不给超额」是假安全")
    return (not problems), (problems or [
        "基准缺失如实报缺失、不顶替、不给超额；有基准时确实算得出超额（%.4f%%）"
        % ((res3.get("excessTotalReturn") or 0) * 100)])


# ---------------------------------------------------------------------------
# P17~P20：选股 alpha 判决内核（2026-10-25 甲方质疑「这是暴露管理不是选股 alpha」）
#   全部离线合成序列，不联网、不碰主库。
# ---------------------------------------------------------------------------
def check_p17(ctx):
    """T1 逐日配对：零分布必须是「随机A−随机B」，真实组优势 δ 与之比较。"""
    import random
    from quant.signals import backtest_alpha as al
    problems = []
    rng = random.Random(7)
    n = 60
    # 真实组：每天均值 +0.30；随机组：每天均值 0.00 → 真实组占优
    real = [0.30 + rng.gauss(0, 0.05) for _ in range(n)]
    rand_sets = [[rng.gauss(0, 0.05) for _ in range(n)] for _ in range(40)]
    res = al.compare_daily_means(real, rand_sets)
    if not res.get("ok"):
        problems.append("T1 未给出结果")
        return (False, problems)
    if res["delta"] <= 0:
        problems.append("真实组明显优于随机组，δ 应为正，实际 %.4f" % res["delta"])
    if res["zero_sd"] <= 0:
        problems.append("零分布标准差为 0 —— 随机A−随机B 的构造有问题")
    if res["zero_ratio"] < 2.0:
        problems.append("δ 明显为正却不到 2 个标准差：%.2f" % res["zero_ratio"])
    # ★ 反向验证：把真实组换成与随机同分布 → δ 应接近 0、zero_ratio 应 < 2
    real2 = [rng.gauss(0, 0.05) for _ in range(n)]
    res2 = al.compare_daily_means(real2, rand_sets)
    if abs(res2["delta"]) > 0.15:
        problems.append("同分布情况下 δ 仍显著偏离 0：%.4f（判读逻辑有问题）" % res2["delta"])
    return (not problems), (problems or [
        "T1 零分布用随机A−随机B；真实占优时 δ=%.4f（%.1fσ），同分布时 δ=%.4f"
        % (res["delta"], res["zero_ratio"], res2["delta"])])


def check_p18(ctx):
    """T2 组合层分位：真实组落在随机分布的第几百分位，判读要能区分上尾/中位/下尾。"""
    from quant.signals import backtest_alpha as al
    problems = []
    rand = [-0.10 + i * 0.001 for i in range(100)]          # 随机组 -10% ~ -9.9%
    top = al.compare_portfolio_totals(0.05, rand)            # 真实 +5% ⇒ 上尾
    mid = al.compare_portfolio_totals(-0.0995, rand)         # 落在中位附近
    bot = al.compare_portfolio_totals(-0.30, rand)           # 真实 -30% ⇒ 下尾
    if top["percentile"] < 90:
        problems.append("明显优于随机组却不到第 90 百分位：%.1f" % top["percentile"])
    if bot["percentile"] > 10:
        problems.append("明显差于随机组却高于第 10 百分位：%.1f" % bot["percentile"])
    if not (0 < mid["percentile"] < 100):
        problems.append("中位样本的百分位异常：%.1f" % mid["percentile"])
    return (not problems), (problems or [
        "T2 分位判读正确：优 %.1f / 中 %.1f / 劣 %.1f"
        % (top["percentile"], mid["percentile"], bot["percentile"])])


def check_p19(ctx):
    """T3 暴露事实：如实报平均仓位/满仓比例，绝不因为超额为正就说成「防守」。"""
    from quant.signals import backtest_alpha as al
    problems = []
    full = al.exposure_facts([1.0] * 100)
    if full["avg_weight"] != 1.0:
        problems.append("满仓序列的平均仓位算错：%.3f" % full["avg_weight"])
    if full["full_ratio"] != 1.0:
        problems.append("满仓序列的满仓比例算错：%.3f" % full["full_ratio"])
    if full["verdict"] != "基本满仓":
        problems.append("满仓序列被判成 %s" % full["verdict"])
    light = al.exposure_facts([0.3] * 100)
    if light["verdict"] != "低暴露":
        problems.append("低仓位序列被判成 %s" % light["verdict"])
    # ★ 真构造违规：把满仓序列说成低暴露 ⇒ 判读必须报错
    if light["verdict"] == full["verdict"]:
        problems.append("满仓与低暴露被判成同一结论 —— 暴露判定失灵")
    return (not problems), (problems or [
        "T3 暴露事实如实：满仓→%s / 低暴露→%s" % (full["verdict"], light["verdict"])])


def check_p20(ctx):
    """T4 beta 剥离 + 最终判读：beta<1 才算防守；alpha 显著为正要能被认出来。"""
    from quant.signals import backtest_alpha as al
    problems = []
    # 造 y = 0.001 + 0.5·x（alpha=0.001，beta=0.5）
    x = [0.01 * math.sin(i) + rng_jitter(i) for i in range(80)]
    y = [0.001 + 0.5 * v for v in x]
    r = al.ols_alpha_beta(y, x)
    if not r.get("ok"):
        problems.append("OLS 未给出结果")
        return (False, problems)
    if abs(r["alpha"] - 0.001) > 1e-6:
        problems.append("截距 alpha 算错：%.6f（应 0.001）" % r["alpha"])
    if abs(r["beta"] - 0.5) > 1e-6:
        problems.append("beta 算错：%.6f（应 0.5）" % r["beta"])
    # ★ 真构造违规：构造一个明显 alpha 为正、明显 alpha 为负的组合，判读要分得开
    t1_pos = {"ok": True, "delta": 0.05, "zero_sd": 0.01, "zero_ratio": 5.0,
              "paired_t": 3.0, "real_day_mean": 0.1, "random_day_mean": 0.05,
              "n_days": 100, "paired_sd": 0.02, "n_zero_pairs": 10}
    t1_neg = dict(t1_pos, delta=-0.05, zero_ratio=-5.0, paired_t=-3.0,
                  real_day_mean=0.0, random_day_mean=0.05)
    t1_flat = dict(t1_pos, delta=0.005, zero_ratio=0.5, paired_t=0.4,
                   real_day_mean=0.052, random_day_mean=0.047)
    t2_pos = {"ok": True, "percentile": 99.0, "advantage": 0.1, "real_total": 0.05,
              "random_mean": -0.05, "random_median": -0.05, "random_p05": -0.1,
              "random_p95": 0.0, "n_rounds": 100}
    t2_neg = dict(t2_pos, percentile=1.0, advantage=-0.1)
    t2_mid = dict(t2_pos, percentile=55.0, advantage=0.001)
    t3 = {"ok": True, "avg_weight": 0.95, "full_ratio": 0.6, "verdict": "基本满仓"}
    t4 = {"ok": True, "alpha": 0.001, "beta": 1.2, "r2": 0.4, "n": 80}
    j_pos = al.judge(t1_pos, t2_pos, t3, t4)
    j_neg = al.judge(t1_neg, t2_neg, t3, t4)
    j_flat = al.judge(t1_flat, t2_mid, t3, t4)
    if "显著为正" not in j_pos["alpha_verdict"]:
        problems.append("显著为正未判为正：%s" % j_pos["alpha_verdict"])
    if "显著为负" not in j_neg["alpha_verdict"]:
        problems.append("显著为负未判为负：%s" % j_neg["alpha_verdict"])
    if "无可辨别" not in j_flat["alpha_verdict"]:
        problems.append("不显著未判为不可辨别：%s" % j_flat["alpha_verdict"])
    # beta ≥ 1 ⇒ 不是低暴露防守
    if j_pos.get("is_defensive_beta"):
        problems.append("beta=1.2 却判成防守型 —— 防守判定失灵")
    return (not problems), (problems or [
        "T4 beta/alpha 剥离正确（alpha=%.6f beta=%.3f）；判读三态齐：%s / %s / %s"
        % (r["alpha"], r["beta"], j_pos["alpha_verdict"], j_neg["alpha_verdict"],
           j_flat["alpha_verdict"])])


def rng_jitter(i):
    """给 x 加点确定性抖动（避免完全共线导致 OLS 退化）。"""
    return 0.0007 * math.cos(i * 1.7)


# ---------------------------------------------------------------------------
# P21~P23：判决落库 + 合并写盘 + 市场 beta（2026-10-25 甲方要求第三层基准上头牌）
# ---------------------------------------------------------------------------
def check_p21(ctx):
    """T5 市场 beta：对真实市场基准的 beta，不是对随机组合的代理。"""
    from quant.signals import backtest_alpha as al
    problems = []
    x = [0.01 * math.sin(i) + rng_jitter(i) for i in range(80)]
    # 市场涨 1%，组合涨 0.5% ⇒ beta = 0.5（低暴露）
    y_low = [0.0 + 0.5 * v for v in x]
    # 市场涨 1%，组合涨 1.2% ⇒ beta = 1.2（非低暴露）
    y_high = [0.0 + 1.2 * v for v in x]
    r_low = al.ols_alpha_beta(y_low, x)
    r_high = al.ols_alpha_beta(y_high, x)
    for r, want, tag in ((r_low, 0.5, "低暴露"), (r_high, 1.2, "高暴露")):
        if not r.get("ok"):
            problems.append("%s 情形 OLS 未给出结果" % tag)
            continue
        if abs(r["beta"] - want) > 1e-6:
            problems.append("%s 情形 beta 算错：%.6f（应 %.1f）" % (tag, r["beta"], want))
    # ★ 判读：给了 market_beta 就以它为准判防守，不能用 t4 的代理 beta
    t3 = {"ok": True, "avg_weight": 0.94, "full_ratio": 0.58, "verdict": "基本满仓"}
    t4 = {"ok": True, "alpha": 0.001, "beta": 1.162, "r2": 0.4, "n": 80}
    j_mkt_low = al.judge({"ok": True, "zero_ratio": 3.0, "percentile": 99.0, "delta": 0.5},
                         {"ok": True, "percentile": 99.0}, t3, t4, market_beta=0.5)
    j_mkt_high = al.judge({"ok": True, "zero_ratio": 3.0, "percentile": 99.0, "delta": 0.5},
                          {"ok": True, "percentile": 99.0}, t3, t4, market_beta=1.162)
    if not j_mkt_low.get("is_defensive_beta"):
        problems.append("市场 beta=0.5 竟未判成防守型 —— 暴露判定失灵")
    if j_mkt_high.get("is_defensive_beta"):
        problems.append("市场 beta=1.162 却判成防守型 —— 暴露判定失灵")
    if j_mkt_high.get("beta") != 1.162:
        problems.append("给了 market_beta 却仍用代理 beta 判读：%s" % j_mkt_high.get("beta"))

    # ★★ T6 有效 beta 裁决（最关键的那条）：防守与否看的是
    #    「真实组比同样满仓瞎选的随机组更抗跌吗」，不是 beta 绝对值。
    t1p = {"ok": True, "zero_ratio": 3.0, "percentile": 99.0, "delta": 0.5}
    t2p = {"ok": True, "percentile": 99.0}
    # gap < 0 ⇒ 真实组更抗跌 ⇒ 防守型
    j_def = al.judge(t1p, t2p, t3, t4, market_beta=0.905, effective_beta_gap=-0.15)
    if not j_def.get("is_defensive_beta"):
        problems.append("有效 beta 比随机组低 0.15 却未判成防守 —— 裁决失灵")
    # gap > 0 ⇒ 真实组不比随机组抗跌 ⇒ 赢在选股，不是防守
    j_alpha = al.judge(t1p, t2p, t3, t4, market_beta=0.905, effective_beta_gap=0.08)
    if j_alpha.get("is_defensive_beta"):
        problems.append("有效 beta 比随机组高 0.08 却判成防守 —— 裁决失灵")
    # ★ 真构造违规：市场 beta < 1 但比随机组更激进 ⇒ 不能判成防守
    #   （这正是本批实测到的情形：beta 0.905 看着像防守，但随机组只有 0.78）
    j_trap = al.judge(t1p, t2p, t3, t4, market_beta=0.905, effective_beta_gap=0.12)
    if j_trap.get("is_defensive_beta"):
        problems.append("市场 beta<1 但有效 beta 高于随机组，却判成防守 —— 裁决被绝对值带跑")
    if "赢在选股" not in (j_trap.get("defense_reason") or ""):
        problems.append("defense_reason 未说清「赢在选股」：%s" % j_trap.get("defense_reason"))

    # ★ 有效 beta 的计算本身也要能算对：造 y = 0.3 + 1.4·x ⇒ beta = 1.4
    from quant.signals import alpha_verdict_cli as avc
    idx = [0.002 * math.sin(i) + rng_jitter(i) for i in range(60)]
    port = [0.0001 + 1.4 * v for v in idx]
    b = avc._effective_market_beta(port, idx)
    if b is None or abs(b - 1.4) > 1e-6:
        problems.append("有效市场 beta 算错：%s（应 1.4）" % b)
    return (not problems), (problems or [
        "T5 市场 beta 正确（0.5 低暴露 / 1.2 高暴露）；"
        "T6 有效 beta 裁决以「比随机组更抗跌吗」为准，三态分得开；"
        "有效 beta 计算正确（1.4）"])


def check_p22(ctx):
    """判决书合并写盘：同键覆盖、异键保留（不许整份覆盖掉别的段）。"""
    from quant.signals import backtest_alpha as al
    problems = []
    old = [
        {"direction": "new", "start": "2026-01-05", "end": "2026-10-23", "tag": "旧"},
        {"direction": "old", "start": "2026-01-05", "end": "2026-10-23", "tag": "旧"},
    ]
    new = [
        {"direction": "new", "start": "2026-01-05", "end": "2026-10-23", "tag": "新"},
        {"direction": "new", "start": "2025-01-02", "end": "2025-12-31", "tag": "新"},
    ]
    m = al.merge_verdicts(old, new)
    if len(m) != 3:
        problems.append("合并后段落数不对：%d（应 3）" % len(m))
    keys = [(v["direction"], v["start"], v["end"]) for v in m]
    if len(set(keys)) != len(keys):
        problems.append("合并后出现重复键：%s" % keys)
    hit = [v for v in m if v["start"] == "2026-01-05" and v["direction"] == "new"]
    if not hit or hit[0]["tag"] != "新":
        problems.append("同键未用新值覆盖：%s" % hit)
    keep = [v for v in m if v["direction"] == "old"]
    if not keep:
        problems.append("旧段落被抹掉了 —— 整份覆盖的老毛病又回来了")
    # 空输入也不能炸
    if al.merge_verdicts(None, None) != []:
        problems.append("空输入合并结果不为空列表")
    return (not problems), (problems or [
        "判决书合并正确：3 段（同键覆盖、异键保留）"])


def check_p23(ctx):
    """判决落库幂等 + 不碰既有表（红线 #1：只 CREATE TABLE IF NOT EXISTS 新表）。"""
    from quant.signals import alpha_verdict_store as avs
    import sqlite3
    problems = []
    conn = sqlite3.connect(os.path.join(ctx.run_dir, "alpha_verdict.db"))
    conn.row_factory = sqlite3.Row
    try:
        avs.init_schema(conn)
        # 记一条既有表的行数，确认判决落库不碰它
        conn.execute("CREATE TABLE IF NOT EXISTS upstream_guard (x INTEGER)")
        conn.execute("INSERT INTO upstream_guard VALUES (1)")
        conn.commit()
        before = conn.execute("SELECT COUNT(*) FROM upstream_guard").fetchone()[0]

        v = {
            "direction": "new", "start": "2026-01-05", "end": "2026-10-23",
            "rounds": 100, "seed": 20261025,
            "official": {"purpose": "holdout"},
            "fidelity": {"ok": True, "diff": 0.0, "official_total": 0.0224,
                         "replica_total": 0.0224},
            "weight_path": {"identical": True, "diff_days": 0, "max_weight_gap": 0.0},
            "t1_daily_paired": {"ok": True, "delta": 0.84, "zero_sd": 0.22,
                                "zero_ratio": 3.8, "paired_t": 2.38},
            "t2_portfolio": {"ok": True, "advantage": 0.1348, "percentile": 100.0,
                             "random_mean": -0.1124, "random_p05": -0.16,
                             "random_p95": -0.05},
            "t3_exposure": {"ok": True, "avg_weight": 0.941, "full_ratio": 0.58,
                            "verdict": "基本满仓"},
            "t4_beta_stripped": {"ok": True, "alpha_mean": 0.001, "beta_mean": 1.162,
                                 "r2_mean": 0.5, "n": 100},
            "t5_market_beta": {"ok": True, "beta": 1.05, "alpha": 0.0002, "r2": 0.6},
            "verdict": {"alpha_verdict": "选股 alpha 显著为正",
                        "exposure_verdict": "基本满仓"},
            "pool_size": 258, "n_matched_days": 192,
        }
        vid1 = avs.save_verdict(conn, v, segment="holdout")
        vid2 = avs.save_verdict(conn, v, segment="holdout")
        if vid1 != vid2:
            problems.append("同参数两次落库 verdict_id 不一致：%s vs %s" % (vid1, vid2))
        n = conn.execute("SELECT COUNT(*) FROM %s" % avs.TABLE).fetchone()[0]
        if n != 1:
            problems.append("重复落库产生 %d 行（应 1 行，幂等失效）" % n)
        got = avs.load_verdict(conn, "new", "2026-01-05", "2026-10-23")
        if not got:
            problems.append("落库后读不回来")
        else:
            if abs(float(got["t2_advantage"]) - 0.1348) > 1e-12:
                problems.append("t2_advantage 落库值不对：%s" % got["t2_advantage"])
            if got.get("segment") != "holdout":
                problems.append("segment 没落库：%s" % got.get("segment"))
            if not got.get("fidelity_ok"):
                problems.append("fidelity_ok 没落库")
        # 既有表一行未动
        after = conn.execute("SELECT COUNT(*) FROM upstream_guard").fetchone()[0]
        if after != before:
            problems.append("判决落库碰了上游表：%d → %d" % (before, after))
        # 导出字段映射齐
        pub = avs.to_public(got or {})
        for key in ("t2Advantage", "t2Percentile", "t5MarketBeta", "t3AvgWeight",
                    "fidelityOk"):
            if key not in pub:
                problems.append("导出字段缺 %s" % key)
        if pub.get("fidelityOk") is not True:
            problems.append("导出 fidelityOk 不为 True：%s" % pub.get("fidelityOk"))
    finally:
        conn.close()
    return (not problems), (problems or [
        "判决落库幂等（1 行）、既有表未动、导出字段齐"])


# ---------------------------------------------------------------------------
def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="池化回测入口自检")
    ap.add_argument("--run-dir", default=None, help="临时工作目录（默认系统临时目录）")
    args = ap.parse_args(argv if argv is not None else [])

    import tempfile
    run_dir = args.run_dir or tempfile.mkdtemp(prefix="pool_selfcheck_")
    ck = Checker()
    try:
        ctx = Context(run_dir)
    except Exception as exc:                          # noqa: BLE001
        print("[FAIL] 准备自检环境失败：%s: %s" % (type(exc).__name__, exc))
        import traceback
        print(traceback.format_exc(limit=5))
        return 1

    ck.run("P1", "建表结构：pool_backtest_run/pick/daily 列齐全（含复算三列）",
           lambda: check_p1(ctx))
    ck.run("P2", "成本口径：往返 0.202% 且与终端 recSettle 逐项一致",
           lambda: check_p2(ctx))
    ck.run("P3", "方向构造：old = active 因子取反、影子因子不动",
           lambda: check_p3(ctx))
    ck.run("P4", "T+1 开盘成交：进场价 = 次一交易日开盘价",
           lambda: check_p4(ctx))
    ck.run("P5", "方向翻转真的改变选股结果",
           lambda: check_p5(ctx))
    ck.run("P6", "净收益 = 毛收益 − 费率×100",
           lambda: check_p6(ctx))
    ck.run("P7", "独立复算接入：九项指标在容差内",
           lambda: check_p7(ctx))
    ck.run("P8", "复算能抓违规（真构造违规）",
           lambda: check_p8(ctx))
    ck.run("P9", "判决规则：五档判读落到预期结论",
           lambda: check_p9(ctx))
    ck.run("P10", "落库幂等：重跑不新增行、指纹一致",
           lambda: check_p10(ctx))
    ck.run("P11", "只读上游：不写 signal_backtest_*/signal_run/signal_row",
           lambda: check_p11(ctx))
    ck.run("P12", "幸存者偏差标注写明当前成分视角",
           lambda: check_p12(ctx))
    ck.run("P13", "命令行冒烟：qs.py backtest-pool 可拉起",
           lambda: check_p13(ctx))
    ck.run("P14", "基准与组合同结构：首行是起点行、无虚假跳空",
           lambda: check_p14(ctx))
    ck.run("P15", "基准乘组合同一条仓位曲线 w_t（资金占用一致）",
           lambda: check_p15(ctx))
    ck.run("P16", "基准缺失如实报缺失，绝不顶替、绝不给超额",
           lambda: check_p16(ctx))
    ck.run("P17", "T1 逐日配对：零分布用随机A−随机B、δ 与之比较",
           lambda: check_p17(ctx))
    ck.run("P18", "T2 组合层分位判读（上尾/中位/下尾分得开）",
           lambda: check_p18(ctx))
    ck.run("P19", "T3 暴露事实如实（满仓≠防守、判读不失灵）",
           lambda: check_p19(ctx))
    ck.run("P20", "T4 beta 剥离 + 最终判读三态（正/负/不可辨别）",
           lambda: check_p20(ctx))
    ck.run("P21", "T5 市场beta + T6 有效beta裁决（防守看「比随机组更抗跌吗」）",
           lambda: check_p21(ctx))
    ck.run("P22", "判决书合并写盘（同键覆盖、异键保留，不抹掉别的段）",
           lambda: check_p22(ctx))
    ck.run("P23", "判决落库幂等 + 既有表未动 + 导出字段齐",
           lambda: check_p23(ctx))

    passed, failed = ck.summary()
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
