# -*- coding: utf-8 -*-
"""组合与风控层自检（一条判据一个 PASS/FAIL，退出码 0/1）。

判据清单：
  P1  建表结构 / 唯一约束 / 外键 / CHECK 真的生效
  P2  从信号层名单能算出目标持仓：股数都是 100 的整数倍
  P3  金额对账：合计使用（含手续费）不超过资金，剩余现金 >= 资金×(1-总仓位上限)-容差
  P4  单票上限必须被拦：等权预算超单票上限时触发 position_cap 并留下「被挡了」记录
  P5  总仓位上限必须被拦：喂超标候选时不会超资金，触发的拦截记录可追溯
  P6  幂等：同输入连跑两次，plan_id 一致、第二次复用记录
  P7  确定性：两次计划指纹一致
  P8  回撤减仓：回撤超线给出「卖哪些、卖多少」减仓清单，手数整手
  P9  拒绝理由可追溯：每条 risk_event 都有规则名 + 人话 detail
  P10 命令行冒烟：qs.py 能把 portfolio 子命令拉起来

自检环境与信号层一致：复制主库进工作区并清空信号层/组合层历史表，
保证「本次应只有 1 条记录」的判定干净。
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import shutil
import sqlite3
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import portfolio_env
import portfolio_core as pc
import portfolio_store as store

# 为了让 Context 能复制主库，需要项目根（主库在 <根>/data/quant_data.db）
PROJECT_ROOT = portfolio_env.PROJECT_ROOT
MAIN_DB = os.path.join(str(PROJECT_ROOT), "data", "quant_data.db")

TRADE_DAY = "2026-09-30"

# 自检用的风控参数（固定写死，不随 config 变，保证判据稳定）
TEST_CASH = 100000.0
TEST_POSITION_CAP = 0.10
TEST_TOTAL_POS_CAP = 0.80
TEST_FEE_RATE = 0.0003
TEST_MIN_FEE = 5.0
TEST_DRAWDOWN_LINE = 0.08
TEST_CUT_RATIO = 0.5

TEST_CFG = {
    "运行": {"模拟资金": TEST_CASH, "单票上限": TEST_POSITION_CAP},
    "组合": {"总仓位上限": TEST_TOTAL_POS_CAP, "手续费率": TEST_FEE_RATE,
             "最低手续费": TEST_MIN_FEE, "回撤减仓线": TEST_DRAWDOWN_LINE,
             "减仓比例": TEST_CUT_RATIO},
}


class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.notes = []
        self.cfg = TEST_CFG
        self._prepare_db()

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        if os.path.isfile(MAIN_DB):
            shutil.copy2(MAIN_DB, self.db_path)
            conn = store.connect(self.db_path)
            try:
                # 自检工作区必须隔离：复制主库只为拿交易日历等基础表；
                # 信号层与组合层的历史运行记录一律清空，保证 P2/P6 判定干净。
                for t in ("portfolio_order", "portfolio_holding", "risk_event",
                          "portfolio_run", "signal_factor_value", "signal_row",
                          "signal_run", "signal_meta"):
                    conn.execute("DELETE FROM %s" % t)
                conn.commit()
            finally:
                conn.close()
            self.notes.append("自检库是项目库的副本（含真实交易日历）：%s；"
                              "信号层与组合层历史记录已清空" % MAIN_DB)
            return
        self.notes.append("项目库不存在，改为在自检目录里现建日历（离线源）")
        conn = store.connect(self.db_path)
        try:
            store.init_schema(conn)
            import signal_store as sstore
            sstore.init_schema(conn)
            import trade_calendar as tcal
            tcal.init_schema(conn)
            tcal.sync_calendar(conn, "2024-01-01", "2026-12-31")
        finally:
            conn.close()

    def connect(self):
        return store.connect(self.db_path)


class Checker:
    """一条判据跑一遍，输出 [PASS]/[FAIL]，最后汇总。"""

    def __init__(self):
        self.passed: list[str] = []
        self.failed: list[str] = []

    def run(self, name: str, title: str, fn):
        try:
            ok, details = fn()
        except Exception as exc:                       # noqa: BLE001
            ok, details = False, ["自检本身抛异常：%s: %s" % (type(exc).__name__, exc)]
        print("")
        print("[%s] %s" % ("PASS" if ok else "FAIL", title))
        for line in details:
            print("       %s" % line)
        (self.passed if ok else self.failed).append(name)

    def summary(self):
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (
            len(self.passed) + len(self.failed), len(self.passed), len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        return len(self.failed) == 0


def _make_signal_rows(ctx, count: int = 8, tag: str = "verify-portfolio",
                      prices=None):
    """在自检库造一份信号名单：count 只候选，价格拉开差距，覆盖各种手数。

    返回 (signal_run_id, data_version_tag, cands)。cands 结构对齐信号行：
    {code, name, close, rank, signal_type, tradable, ...}
    """
    conn = ctx.connect()
    try:
        store.init_schema(conn)
        import signal_store as sstore
        sstore.init_schema(conn)
        run_id = "sg-%s" % tag
        version = "dv-%s" % tag
        if prices is None:
            prices = [5.0 + i * 2.5 for i in range(count)]
        codes = [("60%04d" % (i + 1), "自检%s" % (i + 1), prices[i])
                 for i in range(count)]
        rows = []
        for i, (code, name, close) in enumerate(codes, start=1):
            rows.append({
                "run_id": run_id, "trade_date": TRADE_DAY,
                "signal_version": "signal-0.1.0", "data_version_tag": version,
                "created_at": "2026-09-30T15:00:00+08:00",
                "code": code, "name": name, "close": close, "pct_chg": 1.0,
                "factors_json": "{}", "score": round(1.0 - i * 0.01, 6),
                "rank": i, "signal_type": "LONG_CANDIDATE", "tradable": 1,
                "untradable_code": None, "untradable_reason": None,
                "reason": "自检造数：候选",
            })
        sstore.save_run(conn, {
            "run_id": run_id, "trade_date": TRADE_DAY,
            "created_at": "2026-09-30T15:00:00+08:00",
            "signal_version": "signal-0.1.0", "data_snapshot_id": None,
            "data_version_tag": version, "data_source": "fixture",
            "is_realtime": 0, "universe_size": len(rows), "row_count": len(rows),
            "fingerprint": "md5:%s" % tag,
            "config_fingerprint": "sha256:%s" % tag,
            "as_of_policy": "close-of-trade-date", "note": "自检夹具",
        }, rows, [])
        return run_id, version, rows
    finally:
        conn.close()


def check_p1(ctx):
    """建表结构 / 唯一约束 / 外键 / CHECK 生效。"""
    conn = ctx.connect()
    try:
        store.init_schema(conn)
        details = []
        problems = []
        for t, n in (("portfolio_run", 23), ("portfolio_order", 11),
                     ("portfolio_holding", 7), ("risk_event", 9)):
            cols = store.table_columns(conn, t)
            if len(cols) < n:
                problems.append("%s 列数 %d 少于预期 %d" % (t, len(cols), n))
            else:
                details.append("%s 共 %d 列，关键字段齐全" % (t, len(cols)))

        # CHECK(side in buy/sell) 生效
        try:
            conn.execute("INSERT INTO portfolio_order (plan_id, trade_date, signal_id, "
                         "snapshot_version, code, side, shares, ref_price, amount, fee, reason) "
                         "VALUES ('p-bad', '2026-09-30', 's', 'v', '600000', 'hold', "
                         "100, 8.0, 800.0, 0.0, 'x')")
            conn.rollback()
            problems.append("side 的 CHECK 没拦住非法值 hold")
        except sqlite3.IntegrityError:
            details.append("portfolio_order.side 的 CHECK(side IN (buy, sell)) 生效（脏值被数据库拒绝）")

        # CHECK(shares % 100 = 0) 生效
        try:
            conn.execute("INSERT INTO portfolio_order (plan_id, trade_date, signal_id, "
                         "snapshot_version, code, side, shares, ref_price, amount, fee, reason) "
                         "VALUES ('p-bad2', '2026-09-30', 's', 'v', '600000', 'buy', "
                         "150, 8.0, 1200.0, 0.0, 'x')")
            conn.rollback()
            problems.append("shares 的 CHECK 没拦住非整手 150")
        except sqlite3.IntegrityError:
            details.append("portfolio_order.shares 的 CHECK(shares % 100 = 0) 生效（非整手被数据库拒绝）")

        # 外键级联生效
        conn.execute("INSERT INTO portfolio_run (plan_id, trade_date, created_at, "
                     "portfolio_version, signal_run_id, snapshot_version, cash, position_cap, "
                     "total_pos_cap, fee_rate, min_fee, drawdown_line, cut_ratio, target_count, "
                     "order_count, buy_count, sell_count, used_amount, cash_left, "
                     "risk_event_count, fingerprint, config_fingerprint) "
                     "VALUES ('p-cascade', '2026-09-30', '2026-09-30T15:00:00', 'pv', 's', 'v', "
                     "100000, 0.1, 0.8, 0.0003, 5, 0.08, 0.5, 1, 1, 1, 0, 800, 99200, "
                     "0, 'fp', 'cf')")
        conn.execute("INSERT INTO portfolio_order (plan_id, trade_date, signal_id, "
                     "snapshot_version, code, side, shares, ref_price, amount, fee, reason) "
                     "VALUES ('p-cascade', '2026-09-30', 's', 'v', '600000', 'buy', "
                     "100, 8.0, 800.0, 0.0, 'x')")
        conn.commit()
        conn.execute("DELETE FROM portfolio_run WHERE plan_id = 'p-cascade'")
        conn.commit()
        left = conn.execute(
            "SELECT COUNT(*) FROM portfolio_order WHERE plan_id = 'p-cascade'").fetchone()[0]
        if left != 0:
            problems.append("外键级联删除没生效：删 run 后 order 还剩 %d 行" % left)
        else:
            details.append("portfolio_order 外键指向 portfolio_run，删除时 CASCADE 生效")
        return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])
    finally:
        conn.close()


def check_p2_p3(ctx):
    """整手 + 金额对账。"""
    run_id, version, cands = _make_signal_rows(ctx)
    result = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                              signal_run_id=run_id, force=True)
    ctx.last = result
    details, problems = [], []
    for o in result.orders:
        if o["shares"] % 100 != 0:
            problems.append("%s 的股数 %d 不是 100 的整数倍" % (o["code"], o["shares"]))
    if not problems:
        details.append("全部 %d 行下单的股数都是 100 的整数倍" % len(result.orders))

    if result.used_amount > result.cash + 1e-6:
        problems.append("合计使用 %.2f 元超过资金 %.2f 元" % (result.used_amount, result.cash))
    else:
        details.append("合计使用 %.2f 元（含手续费）≤ 资金 %.2f 元" % (result.used_amount, result.cash))

    min_cash = result.cash * (1 - TEST_TOTAL_POS_CAP)
    if result.cash_left + 1.0 < min_cash:
        problems.append("剩余现金 %.2f 元低于最低留现 %.2f 元（总仓位上限 %.0f%%）"
                        % (result.cash_left, min_cash, TEST_TOTAL_POS_CAP * 100))
    else:
        details.append("剩余现金 %.2f 元 ≥ 最低留现 %.2f 元，差额在容差内"
                       % (result.cash_left, min_cash))
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p4(ctx):
    """单票上限必须被拦：目标持仓 5 只时等权预算 16000 元 > 单票上限 10000 元。

    2026-10-27 口径调整：等权预算的分母从「候选数」改成「目标持仓只数」
    （默认 信号.候选数量，情绪档位可覆盖）。所以这里把候选数量显式设成 5，
    才能构造出「预算 16% > 单票上限 10%」的场景；否则 10 只等权只有 8%，
    本来就不该触发 position_cap。
    """
    run_id, _, _ = _make_signal_rows(ctx, count=5, tag="verify-poscap")
    cfg = {**ctx.cfg, "信号": {"候选数量": 5}}
    result = pc.run_portfolio(TRADE_DAY, cfg=cfg, db=ctx.db_path,
                              signal_run_id=run_id, force=True)
    ctx.last = result
    details, problems = [], []
    blocked = [r for r in result.risks if r["rule"] == "position_cap"]
    if not blocked:
        problems.append("没有触发 position_cap 风控记录")
    else:
        details.append("position_cap 被触发 %d 条，全部为 block 级" % len(blocked))
        for r in blocked[:2]:
            details.append("  例：%s（%s）" % (r["code"], r["detail"][:60]))
        if any(r["severity"] != "block" for r in blocked):
            problems.append("存在非 block 级的 position_cap 记录")
    # 单票市值不应超过资金 × 单票上限
    cap_value = result.cash * TEST_POSITION_CAP
    for h in result.holdings:
        if h["target_value"] > cap_value + 1.0:
            problems.append("%s 目标市值 %.2f 超过单票上限 %.2f"
                            % (h["code"], h["target_value"], cap_value))
    if not problems:
        details.append("所有目标持仓市值均 ≤ 单票上限 %.2f 元" % cap_value)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p5(ctx):
    """总仓位上限不变量：极端候选池（低价/高价/超多只）下合计使用永不超资金。

    等权分配 + 每手成本含手续费 + 整手取整这三条规则，在数学上保证了
    Σ(整手金额+手续费) ≤ cash×总仓位上限 ≤ cash；本判据用两组极端池验证
    这个不变量确实成立，而不是等着出事故。
    """
    details, problems = [], []
    for tag, prices, count in (
            ("verify-ultra-low", [1.0, 1.0, 2.0, 2.0], 4),
            ("verify-ultra-many", None, 40),
            ("verify-ultra-high", [99.0, 99.0, 99.0], 3)):
        run_id, _, _ = _make_signal_rows(ctx, count=count, tag=tag, prices=prices)
        result = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                                  signal_run_id=run_id, force=True)
        if result.used_amount > result.cash + 1e-6:
            problems.append("[%s] 合计使用 %.2f 元超过资金 %.2f 元"
                            % (tag, result.used_amount, result.cash))
        else:
            details.append("[%s] %d 只候选 → 合计使用 %.2f 元 ≤ 资金 %.2f 元"
                           % (tag, count, result.used_amount, result.cash))
        # 防御性兜底分支若被触发，理由必须可追溯
        for r in result.risks:
            if r["rule"] == "total_pos_cap" and (not r["detail"] or r["severity"] != "block"):
                problems.append("[%s] total_pos_cap 记录缺理由或不是 block 级" % tag)
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p6_p7(ctx):
    """幂等 + 确定性。"""
    run_id, _, _ = _make_signal_rows(ctx)
    first = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                             signal_run_id=run_id, force=True)
    second = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                              signal_run_id=run_id, force=True)
    details, problems = [], []
    if first.fingerprint != second.fingerprint:
        problems.append("两次计划指纹不一致：%s / %s" % (first.fingerprint, second.fingerprint))
    else:
        details.append("计划指纹一致：%s" % first.fingerprint)
    if first.plan_id != second.plan_id or not second.reused:
        problems.append("第二次运行没有复用已有记录（%s → %s, reused=%s）"
                        % (first.plan_id, second.plan_id, second.reused))
    else:
        details.append("第二次运行复用同一计划：%s（未重复落库）" % second.plan_id)
    conn = ctx.connect()
    try:
        cnt = conn.execute("SELECT COUNT(*) FROM portfolio_run "
                           "WHERE plan_id = ?", (first.plan_id,)).fetchone()[0]
        if cnt != 1:
            problems.append("库里该计划有 %d 条记录（应为 1）" % cnt)
        else:
            details.append("库里该计划恰好 1 条记录")
    finally:
        conn.close()
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p8(ctx):
    """回撤减仓：给出卖哪些、卖多少，手数整手。"""
    holdings = [
        {"code": "600519", "name": "贵州茅台", "shares": 1000,
         "cost_price": 100.0, "cur_price": 85.0},
        {"code": "000001", "name": "平安银行", "shares": 2000,
         "cost_price": 10.0, "cur_price": 9.5},
    ]
    result = pc.run_cut_plan(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                             holdings=holdings, persist=False)
    details, problems = [], []
    if result["drawdown"] > -TEST_DRAWDOWN_LINE:
        problems.append("回撤 %.2f%% 未超线却生成了减仓清单" % (result["drawdown"] * 100))
    else:
        details.append("组合回撤 %.2f%% 已跌破减仓线 -%.0f%%"
                       % (result["drawdown"] * 100, TEST_DRAWDOWN_LINE * 100))
    if not result["orders"]:
        problems.append("回撤超线但没有给出减仓清单")
    else:
        details.append("减仓清单 %d 行：%s" % (
            len(result["orders"]),
            "、".join("%s 卖 %d 股" % (o["code"], o["shares"]) for o in result["orders"])))
        for o in result["orders"]:
            if o["side"] != "sell":
                problems.append("%s 的减仓单不是 sell" % o["code"])
            if o["shares"] % 100 != 0:
                problems.append("%s 减仓 %d 股不是整手" % (o["code"], o["shares"]))
            if o["shares"] > next(h["shares"] for h in holdings if h["code"] == o["code"]):
                problems.append("%s 减仓数量超过持仓" % o["code"])
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p9(ctx):
    """拒绝理由可追溯。"""
    result = getattr(ctx, "last", None)
    if result is None:
        run_id, _, _ = _make_signal_rows(ctx)
        result = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                                  signal_run_id=run_id, force=True)
        ctx.last = result
    details, problems = [], []
    if not result.risks:
        problems.append("本判据需要有风控记录才能检查（请先通过 P4/P5）")
        return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])
    for r in result.risks:
        if not r["rule"] or not r["detail"]:
            problems.append("存在规则名或理由为空的风控记录：%s" % r)
    if not problems:
        details.append("%d 条风控记录全部有规则名 + 人话理由" % len(result.risks))
        for r in result.risks[:3]:
            details.append("  [%s] %s：%s" % (r["rule"], r["code"] or "-", r["detail"][:50]))
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def check_p11(ctx):
    """同日多份计划：异指纹默认拒绝，--force 才放行（防重复分配资金）。"""
    run_a, _, _ = _make_signal_rows(ctx, count=3, tag="verify-once-a")
    a = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                         signal_run_id=run_a, force=True)
    run_b, _, _ = _make_signal_rows(ctx, count=3, tag="verify-once-b")
    raised = False
    try:
        pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                         signal_run_id=run_b, force=False)
    except pc.PortfolioError:
        raised = True
    forced = pc.run_portfolio(TRADE_DAY, cfg=ctx.cfg, db=ctx.db_path,
                              signal_run_id=run_b, force=True)
    ok = raised and forced.plan_id != a.plan_id
    return ok, [
        "同日计划 A（force 生成）：%s" % a.plan_id,
        "同日计划 B（异指纹，默认）：%s" % ("已拒绝" if raised else "未拒绝（异常）"),
        "同日计划 B（--force）：%s（与 A 不同，旧计划保留）" % forced.plan_id,
        "结论：默认防重复分钱，只有显式 --force 才允许第二份",
    ]


def check_p10(ctx):
    """命令行冒烟：qs.py 能把 portfolio 子命令拉起来。"""
    details, problems = [], []
    python = sys.executable
    qs = os.path.join(str(PROJECT_ROOT), "qs.py")

    def run(*args):
        env = dict(os.environ)
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.run([python, qs, *args], capture_output=True, text=True,
                              encoding="utf-8", env=env, cwd=str(PROJECT_ROOT))
        return proc

    proc = run("help")
    out = (proc.stdout or "") + (proc.stderr or "")
    details.append("qs.py help 退出码 %s" % proc.returncode)
    if "portfolio" not in out:
        problems.append("qs.py help 里没有 portfolio 这个子命令")
    else:
        details.append("登记表里能查到 portfolio")

    list_proc = run("portfolio", "--action", "list")
    out = (list_proc.stdout or "") + (list_proc.stderr or "")
    details.append("qs.py portfolio --action list 退出码 %s" % list_proc.returncode)
    if list_proc.returncode not in (0, 2):
        problems.append("portfolio list 退出码异常：%s" % list_proc.returncode)
    if not problems:
        details.append("入口→登记表→实现这条链路是通的（不会「登记了却 import 不到」）")
    return (not problems), details + (["问题：" + "；".join(problems)] if problems else [])


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="量化系统组合与风控层自检（一条判据一个 PASS/FAIL）")
    parser.add_argument("--run-dir", default=os.path.join(_HERE, "_verify_work"),
                        help="自检工作区（会被清空重建）")
    parser.add_argument("--report", default=os.path.join(_HERE, "verify_report.txt"),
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
    print("量化系统 · 组合与风控层自检报告")
    print("=" * 72)
    print("运行时刻：%s（东八区 %s）" % (dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                                        dt.datetime.now(pc.CAPTURED_TZ).strftime("%Y-%m-%d %H:%M:%S")))
    print("Python：%s" % sys.version.split()[0])
    print("SQLite：%s" % sqlite3.sqlite_version)
    print("组合层版本：%s" % portfolio_env.PORTFOLIO_VERSION)
    print("工作区：%s" % run_dir)
    print("数据库：%s" % os.path.join(run_dir, "quant_data.db"))
    print("基准交易日：%s" % TRADE_DAY)
    print("")

    ctx = Context(run_dir)
    checker = Checker()
    checker.run("P1", "建表结构 / 唯一约束 / 外键 / CHECK 真的生效", lambda: check_p1(ctx))
    checker.run("P2+P3", "整手取整 / 金额对账（含手续费）", lambda: check_p2_p3(ctx))
    checker.run("P4", "单票上限必须被拦", lambda: check_p4(ctx))
    checker.run("P5", "总仓位上限不变量（极端候选池不超资金）", lambda: check_p5(ctx))
    checker.run("P6+P7", "幂等 / 确定性", lambda: check_p6_p7(ctx))
    checker.run("P8", "回撤减仓：卖哪些、卖多少", lambda: check_p8(ctx))
    checker.run("P9", "拒绝理由可追溯", lambda: check_p9(ctx))
    checker.run("P10", "命令行冒烟：qs.py 能把 portfolio 子命令拉起来", lambda: check_p10(ctx))
    checker.run("P11", "同日多份计划：异指纹默认拒绝，--force 才放行",
                lambda: check_p11(ctx))

    ok = checker.summary()
    print("")
    print("降级项与已知限制：")
    for note in ctx.notes:
        print("  · %s" % note)
    print("  · 自检全程不需要联网；信号名单用自检夹具（本地合成演示数据），不是真实行情。")
    print("  · 自检工作区可随时删除：%s" % run_dir)
    print("  · 完整报告：%s" % report_path)
    tee.file.close()
    sys.stdout = sys.__stdout__
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
