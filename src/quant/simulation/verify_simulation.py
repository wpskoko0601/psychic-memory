# -*- coding: utf-8 -*-
"""纸上模拟层自检（一条判据一个 PASS/FAIL，退出码 0/1）。

判据清单：
  S1  买入成交：现金够的 buy 全部成交，持仓与现金账目正确
  S2  卖出与已实现盈亏：cut/卖出单成交，realized_pnl 计算正确（含费用）
  S3  现金不足跳过：买不起的整手单被跳过并在 note 里留痕
  S4  逐日盯市：次日收盘价变化 → 持仓市值 / 浮盈 / 总资产随之正确变化
  S5  回撤：价格下跌 → 当日 drawdown 与 run.max_drawdown 计算正确
  S6  幂等：同输入连跑两次复用记录、行数不变
  S7  命令行冒烟：qs.py simulation run/status/trades/daily/positions 退出码 0
  S8  落库可读回：trade / position / daily 读回与断言一致
  S9  订单对齐：每笔成交都能在组合层 portfolio_order 里溯源（跳过除外）
  S10 只读上游：跑完模拟后 组合层/信号层 的表行数不变（模拟不污染输入）
  S11 ★口径：成交价取自「T+1 开盘」而不是任何一天的收盘（T+1 成交的铁证）
  S12 统一指标：九项（总收益/年化/回撤/日胜率/夏普/换手/换手年化/n_days）落库且与独立重算一致（第五批）
  S13 自动复核：run 收尾真的会跑独立复核；篡改报告值必须报出（第五批·批2）
  S14 ★幂等对称：同指纹重跑整只刷新（汇总跟逐日走、多余子行被清）—— Q19 回归防线
  S15 ★账本跟上 run：事件整段缺失时补齐、重复重跑不翻倍 —— Q19 另一半的回归防线

★ 成交口径（2026-10-16 起）：**T 日收盘出信号 → T+1 开盘成交**。
  夹具因此把「开盘价」和「收盘价」**故意设成不同的值**：
  day1 收盘下单 → day2 开盘成交（成交价 = day2 的 open ≠ day2 的 close）；
  day2 收盘下单 → day3 开盘成交。只有这样才能真的测出「用的是哪个价」——
  如果 open 和 close 取同一个数，任何写法都能让断言通过，那就等于没测。

自检环境与其它层一致：复制主库进工作区，清空模拟层 + 组合层 + 信号层历史表，
用最近 3 个真实开市日造「买入 → 盯市 → 卖出 → 下跌」四段夹具。
"""

from __future__ import annotations

import datetime as dt
import math as _math
import os
import shutil
import sqlite3
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import simulation_env
import simulation_store as store
from simulation_core import run_simulation
from quant import metrics as mt
from quant.core import metrics_check as mcheck         # S13 用

PROJECT_ROOT = simulation_env.PROJECT_ROOT
MAIN_DB = os.path.join(str(PROJECT_ROOT), "data", "quant_data.db")
QS_PY = os.path.join(str(PROJECT_ROOT), "qs.py")

# 自检资金（固定写死）：账户起始资金固定 10 万，其余配置参数**跟随真实 config**。
# 为什么跟随 config：param_guard 会拿「本次生效参数」比基线，而 S7 的 CLI 冒烟子进程
# 读的是**真实 config.yaml**（候选数量=10 等）。若这里把候选数量等写成白名单默认值 5，
# 就会和 CLI 子进程（10）对不上 → 误报 ParamDrift。让夹具 cfg 与真实 config 同源，
# 进程内自检与 CLI 子进程才落在同一基线上。被测的是**模拟逻辑**（T+1/费用/盈亏/幂等/账本），
# 这些参数值本身不是被测对象，只需前后一致即可。
TEST_CASH = 100000.0
# 成交成本期望值用的常量（2026-10-24 统一到 recSettle，与 simulation_core 代码常量一致）：
#   单边佣金万2.5 + 过户万0.1 + 滑点5bp；卖出再加印花税0.05%；往返合计 0.202%。
# ⚠ 这些只用于**算自检期望值**与订单估算；实际收费走 simulation_core 的硬编码常量
#   （费用是写死的代码常量、不是可调参数，故不从此处配置读取）。
TEST_COMMISSION_RATE = 0.00025
TEST_TRANSFER_RATE = 0.00001
TEST_SLIPPAGE_RATE = 0.00050
TEST_STAMP_RATE = 0.00050
TEST_SIDE_RATE = TEST_COMMISSION_RATE + TEST_TRANSFER_RATE + TEST_SLIPPAGE_RATE   # 0.00076

# 夹具 cfg = 真实 config（保证进程内自检与 S7 CLI 子进程同基线），只把起始资金固定成 10 万。
TEST_CFG = dict(simulation_env.load_cfg())
TEST_CFG["运行"] = {**TEST_CFG.get("运行", {}), "模拟资金": TEST_CASH}

# 模拟层与上游要被清空的表
RESET_TABLES = (
    "simulation_run", "simulation_trade", "simulation_position", "simulation_daily",
    "portfolio_run", "portfolio_order", "portfolio_holding", "risk_event",
    "signal_run", "signal_row", "signal_factor_value", "signal_meta",
    "signal_quote",                       # T+1 成交价的来源（夹具自己造）
    "order_status",                       # 任务卡 103 活2：订单状态机表也归本层夹具管
    "data_snapshot", "snapshot_manifest", "artifact_snapshot_link",
    # 参数基线与审计账本也要清：自检库是主库的副本，会连带继承主库的 param_baseline
    # （按主库 config 的 top_n=10 等建的）与历史 audit_event。若不清，guard_params 会拿
    # 主库基线（top_n=10）比对本层夹具（TEST_CFG 默认 top_n=5）→ 误报 ParamDrift，
    # 把整套自检挡死。清掉后 guard_params 首跑按 TEST_CFG 重新建基线，自检才自洽。
    "param_baseline", "audit_event",
)

# 上游表：模拟层只许读、不许写。S10 逐个比行数。
UPSTREAM_TABLES = ("portfolio_run", "portfolio_order", "signal_run",
                   "signal_row", "signal_quote")


def _recent_trade_days(conn: sqlite3.Connection, n: int) -> list:
    rows = [r[0] for r in conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open = 1 "
        "ORDER BY cal_date DESC LIMIT ?", (int(n),))]
    return list(reversed(rows))


class Context:
    """一次自检运行的全部环境。"""

    def __init__(self, run_dir: str):
        self.run_dir = run_dir
        self.db_path = os.path.join(run_dir, "quant_data.db")
        self.notes = []
        self.cfg = TEST_CFG
        self.days: list = []
        self._prepare_db()

    def _prepare_db(self):
        os.makedirs(self.run_dir, exist_ok=True)
        if os.path.isfile(MAIN_DB):
            shutil.copy2(MAIN_DB, self.db_path)
            conn = store.connect(self.db_path)
            try:
                store.init_schema(conn)
                import portfolio_store as pstore
                pstore.init_schema(conn)
                import signal_store as sstore
                sstore.init_schema(conn)
                for t in RESET_TABLES:
                    conn.execute("DELETE FROM %s" % t)
                conn.commit()
                self.days = _recent_trade_days(conn, 3)
            finally:
                conn.close()
            self.notes.append("自检库是项目库的副本（含真实交易日历）：%s；"
                              "模拟层/组合层/信号层历史记录已清空" % MAIN_DB)
            self.notes.append("夹具交易日：%s" % "、".join(self.days))
            return
        raise RuntimeError("主库不存在：%s（先跑一次数据层）" % MAIN_DB)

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

    def summarize(self, report_path: str) -> int:
        print("")
        print("=" * 72)
        print("汇总：共 %d 条判据，PASS %d，FAIL %d"
              % (len(self.passed) + len(self.failed), len(self.passed),
                 len(self.failed)))
        if self.failed:
            print("  未通过：%s" % "、".join(self.failed))
        print("=" * 72)
        with open(report_path, "w", encoding="utf-8") as fh:
            fh.write("纸上模拟层自检报告 %s\n" % simulation_env.SIMULATION_VERSION)
            fh.write("时间：%s\n"
                     % dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
                     .isoformat(timespec="seconds"))
            fh.write("PASS %d / FAIL %d\n" % (len(self.passed), len(self.failed)))
            fh.write("结论：%d/%d 通过\n" % (len(self.passed),
                                            len(self.passed) + len(self.failed)))
            fh.write("未通过：%s\n" % ("、".join(self.failed) if self.failed else "无"))
        return 0 if not self.failed else 1


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------
def _seed_signal(ctx, day: str, run_suffix: str, quotes: dict) -> str:
    """写一个信号层 run + 名单（收盘价）+ 当日行情快照（开盘价），返回 run_id。

    quotes: {code: (name, close, open[, quote_close])}。
      · close      → signal_row（**盯市**用，模拟层一直读这张）
      · open       → signal_quote（**T+1 成交价**用）
      · quote_close→ signal_quote.close（**次日涨跌停判定用的前收**；缺省 = close）
    三者**故意设成不同的数**：S11 正是靠 open/close 的差值证明成交价取的是
    open；而 quote_close 独立，是为了让夹具的 T+1 开盘价落在真实涨跌停内
    （否则 11.5 相对前收 10 是涨停，会被 2026-10-27 新增的 T+1 判定拒单）。
    """
    conn = ctx.connect()
    try:
        run_id = "sg-sim-%s-%s" % (day.replace("-", ""), run_suffix)
        now = (dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
               .isoformat(timespec="seconds"))
        conn.execute(
            "INSERT INTO signal_run (run_id, trade_date, created_at, signal_version, "
            "data_snapshot_id, data_version_tag, data_source, is_realtime, "
            "universe_size, row_count, fingerprint, config_fingerprint, as_of_policy, "
            "note) VALUES (?, ?, ?, 'signal-0.1.0', NULL, 'dv-sim-test', 'fixture', 0, "
            "?, ?, 'fp-sim', 'fp-sim', 'fixture', '自检夹具')",
            (run_id, day, now, len(quotes), len(quotes)))
        quote_rows = []
        for i, (code, vals) in enumerate(quotes.items(), start=1):
            name, close, op = vals[0], vals[1], vals[2]
            quote_close = vals[3] if len(vals) > 3 else close
            conn.execute(
                "INSERT INTO signal_row (run_id, trade_date, code, name, close, "
                "pct_chg, momentum_20, ma_position_20, amount_ratio_5_20, "
                "volatility_20, factors_json, score, rank, signal_type, tradable, "
                "untradable_code, untradable_reason, reason, signal_version, "
                "data_version_tag, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, "
                "'{}', ?, ?, 'buy', 1, NULL, '', '自检夹具', 'signal-0.1.0', "
                "'dv-sim-test', ?)",
                (run_id, day, code, name, close, round(100 - i, 2), i, now))
            quote_rows.append((day, code, name, float(op),
                               max(float(op), float(quote_close)),
                               min(float(op), float(quote_close)),
                               float(quote_close), 1_000_000.0, 0.0,
                               run_id, "fixture", now))
        conn.executemany(
            "INSERT INTO signal_quote (trade_date, code, name, open, high, low, close, "
            "volume, amount, run_id, source, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT (trade_date, code) DO UPDATE SET name=excluded.name, "
            "open=excluded.open, high=excluded.high, low=excluded.low, "
            "close=excluded.close, volume=excluded.volume, amount=excluded.amount, "
            "run_id=excluded.run_id",
            quote_rows)
        conn.commit()
        return run_id
    finally:
        conn.close()


def _seed_plan(ctx, day: str, plan_suffix: str, signal_run_id: str,
               orders: list) -> str:
    """写一个组合层计划及其下单清单，返回 plan_id。"""
    conn = ctx.connect()
    try:
        plan_id = "pf-sim-%s-%s" % (day.replace("-", ""), plan_suffix)
        conn.execute(
            "INSERT INTO portfolio_run (plan_id, trade_date, created_at, "
            "portfolio_version, signal_run_id, snapshot_version, cash, position_cap, "
            "total_pos_cap, fee_rate, min_fee, drawdown_line, cut_ratio, "
            "target_count, order_count, buy_count, sell_count, used_amount, "
            "cash_left, risk_event_count, fingerprint, config_fingerprint, note) "
            "VALUES (?, ?, ?, 'portfolio-0.1.0', ?, 'dv-sim-test', ?, 0.1, 0.8, "
            "0.0003, 5.0, 0.08, 0.5, 0, ?, 0, 0, 0, ?, 0, 'fp-sim', 'fp-sim', "
            "'自检夹具')",
            (plan_id, day,
             dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
             .isoformat(timespec="seconds"), signal_run_id, TEST_CASH,
             len(orders), 0.0))
        for o in orders:
            conn.execute(
                "INSERT INTO portfolio_order (plan_id, trade_date, signal_id, "
                "snapshot_version, code, side, shares, ref_price, amount, fee, "
                "reason) VALUES (?, ?, ?, 'dv-sim-test', ?, ?, ?, ?, ?, ?, ?)",
                (plan_id, day, signal_run_id, o["code"], o["side"], o["shares"],
                 o["price"], round(o["shares"] * o["price"], 2),
                 round(o["shares"] * o["price"] * TEST_SIDE_RATE, 2),
                 o.get("reason") or "自检夹具"))
        conn.commit()
        return plan_id
    finally:
        conn.close()


def _build_fixture(ctx) -> None:
    """造四段夹具（T+1 口径）：day1 收盘下单 → day2 开盘成交 → day2 收盘下单
    → day3 开盘成交 → day3 收盘下跌（测回撤）。

    数值设计 —— **开盘价与收盘价故意不同**，这是本夹具的关键：
      day1 收盘：600001=10.0  600002=20.0  600003=50.0   （下单时的参考价，不再是成交价）
      day2 开盘：600001=11.5  600002=19.5  600003=52.5   ← day1 那批单的真实成交价
      day2 收盘：600001=11.0  600002=19.0                （盯市用）
      day3 开盘：600001=7.5                              ← day2 那笔卖单的真实成交价
      day3 收盘：600001=8.0   600002=15.0                （盯市用，测回撤）

    ★ 第四列 quote_close 是 **signal_quote.close**（次日涨跌停判定用的前收），
      故意与 signal_row.close 分开：day2 开盘 11.5 若相对「前收 10」就是涨停，
      会被 T+1 可成交性判定拒单。把前收设成 11.5（= day2 开盘），开盘价落在
      涨跌停内，才能在不篡改真实规则的前提下验证“成交价取 T+1 开盘”。
      盯市读的是 signal_row.close（10/11/8），与 quote_close 无关。
    """
    d1, d2, d3 = ctx.days
    # day1：名单 3 只 + 计划买 3 只（第三只现金必然不足）
    sg1 = _seed_signal(ctx, d1, "a", {
        "600001": ("测试甲", 10.0, 10.2, 11.5),
        "600002": ("测试乙", 20.0, 20.5, 19.5),
        "600003": ("测试丙", 50.0, 51.0, 52.5),
    })
    _seed_plan(ctx, d1, "a", sg1, [
        {"code": "600001", "side": "buy", "shares": 1000, "price": 10.0},
        {"code": "600002", "side": "buy", "shares": 500, "price": 20.0},
        # day2 开盘 52.5 × 2000 = 105000 + 费 79.8 > 当时现金 78733.85 → 必跳过
        {"code": "600003", "side": "buy", "shares": 2000, "price": 50.0},
    ])
    # day2：开盘价（给 day1 的单成交）+ 收盘价（盯市）；再下卖单
    sg2 = _seed_signal(ctx, d2, "b", {
        "600001": ("测试甲", 11.0, 11.5, 8.0),
        "600002": ("测试乙", 19.0, 19.5, 19.0),
        "600003": ("测试丙", 52.0, 52.5, 52.0),
    })
    _seed_plan(ctx, d2, "b", "cut:" + d2, [
        {"code": "600001", "side": "sell", "shares": 500, "price": 11.0},
    ])
    # day3：开盘价（给 day2 的卖单成交）+ 收盘价大跌（测回撤）
    _seed_signal(ctx, d3, "c", {
        "600001": ("测试甲", 8.0, 7.5, 8.0),
        "600002": ("测试乙", 15.0, 15.0, 15.0),
    })
    _ = sg2


# ---------------------------------------------------------------------------
# 判据
# ---------------------------------------------------------------------------
def check_s1(ctx):
    """买入成交：2 笔 buy、2 只持仓，现金 = 初始 − 两单 **T+1 开盘**成本 + 卖出回款。"""
    _build_fixture(ctx)
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    buys = [t for t in res.trades if t["side"] == "buy"]
    # 100000 − 11508.74(600001: 1000×11.5 + 费8.74) − 9757.41(600002: 500×19.5 + 费7.41)
    #        + 3745.28(600001 卖 500@7.5 − 费4.72) = 82479.13
    # 成本（2026-10-24 recSettle 口径）：买入单边 0.076% = 万2.5+过户万0.1+滑点5bp；
    #   卖出单边 0.126% = 0.076% + 印花税0.05%。
    #   · 600001 买 11500×0.00076 = 8.74；600002 买 9750×0.00076 = 7.41；
    #     600001 卖 3750×0.00126 = 4.725 → round 到 4.72（浮点边，故现金容差放到 0.02）。
    ok = (len(buys) == 2 and len(res.positions) == 2
          and abs(res.end_cash - 82479.13) < 0.02
          and abs(res.initial_cash - TEST_CASH) < 0.01)
    return ok, [
        "成交 %d 笔（买 %d / 卖 %d），持仓 %d 只"
        % (res.trade_count, len(buys), res.trade_count - len(buys),
           len(res.positions)),
        "期末现金 %.2f（期望 82479.13 = 100000 − 11508.74 − 9757.41 + 3745.28）"
        % res.end_cash,
        "600001 成本价 %.4f（期望 11.5087 = (1000×11.5+8.74)/1000），"
        "600002 成本价 %.4f（期望 19.5148）"
        % (next(p["cost_price"] for p in res.positions if p["code"] == "600001"),
           next(p["cost_price"] for p in res.positions if p["code"] == "600002")),
    ]


def check_s2(ctx):
    """卖出与已实现盈亏：600001 在 **day3 开盘** 卖 500 @7.5，
    realized = (7.5 − 11.5087)×500 − 4.73 = −2009.10（费用含佣金/过户/滑点 + 印花税）。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    sells = [t for t in res.trades if t["side"] == "sell"]
    if not sells:
        return False, ["没有卖出成交"]
    t = sells[0]
    ok = (t["code"] == "600001" and t["shares"] == 500
          and t["trade_date"] == ctx.days[2]          # 成交日 = day3（决策日 day2 的下一个交易日）
          and abs(t["price"] - 7.5) < 1e-6            # 价 = day3 开盘
          and abs(t["realized_pnl"] - (-2009.10)) < 0.05)
    return ok, [
        "%s 卖 %d 股 @%.2f（%s 成交），已实现盈亏 %.2f（期望 −2009.10）"
        % (t["code"], t["shares"], t["price"], t["trade_date"], t["realized_pnl"]),
        "卖出后 600001 剩余持仓 %d 股"
        % next(p["shares"] for p in res.positions if p["code"] == "600001"),
    ]


def check_s3(ctx):
    """现金不足跳过：600003 的买入单被跳过并留痕。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    ok = (res.skipped_count == 1 and "600003" in res.note)
    return ok, [
        "跳过 %d 笔（期望 1），note 含 600003：%s"
        % (res.skipped_count, res.note or "（空）"),
        "成交明细中没有 600003 的买入记录：%s"
        % ("确认" if not any(t["code"] == "600003" for t in res.trades) else "异常"),
    ]


def check_s4(ctx):
    """逐日盯市：day2 收盘 600001=11 / 600002=19 → 持仓市值 20500、浮盈 −766.15。

    持仓是 **day2 开盘**才建立的（T+1 成交），所以 day2 收盘时已经有仓；
    day1 收盘则一笔未成交、账户原封不动 —— 这正是 T+1 口径的直接后果。
    """
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    d = next(x for x in res.dailies if x["trade_date"] == ctx.days[1])
    ok = (abs(d["position_value"] - 20500.0) < 0.01
          and abs(d["pnl_float"] - (-766.15)) < 0.05
          and abs(d["cash"] - 78733.85) < 0.01)
    return ok, [
        "day2 持仓市值 %.2f（期望 20500 = 1000×11 + 500×19）" % d["position_value"],
        "day2 浮盈 %.2f（期望 −766.15 = 20500 − 21266.15 成本）" % d["pnl_float"],
        "day2 现金 %.2f（期望 78733.85 = 100000 − 11508.74 − 9757.41）" % d["cash"],
    ]


def check_s5(ctx):
    """回撤：day3 价格下跌 → 当日 drawdown > 0，run.max_drawdown 正确。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    d3 = next(x for x in res.dailies if x["trade_date"] == ctx.days[2])
    # day3: 持仓 = 500×8 + 500×15 = 11500；总资产 = 82479.12 + 11500 = 93979.12
    # 峰值 = day1 的 100000（day1 收盘时 T+1 尚未到，一笔未成交，账户原样）
    expect_dd = (100000.0 - 93979.12) / 100000.0
    ok = (d3["drawdown"] > 0 and abs(res.max_drawdown - expect_dd) < 1e-4)
    return ok, [
        "day3 总资产 %.2f、回撤 %.4f%%（期望 %.4f%%）"
        % (d3["total_value"], d3["drawdown"] * 100, expect_dd * 100),
        "run.max_drawdown %.4f%%" % (res.max_drawdown * 100),
    ]


def check_s11(ctx):
    """★口径：成交价取自「T+1 开盘」，成交日也必须是 T+1 —— 不是任何一天的收盘。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    d1, d2, d3 = ctx.days
    buy = next((t for t in res.trades
                if t["code"] == "600001" and t["side"] == "buy"), None)
    sell = next((t for t in res.trades if t["side"] == "sell"), None)
    if buy is None or sell is None:
        return False, ["夹具里找不到 600001 的买入 / 卖出成交"]
    ok = (
        # 买入：day1 决策 → day2 开盘成交
        buy["trade_date"] == d2
        and abs(buy["price"] - 11.5) < 1e-6      # = day2 开盘
        and abs(buy["price"] - 10.0) > 1e-6      # ≠ day1 收盘（旧口径会用这个）
        and abs(buy["price"] - 11.0) > 1e-6      # ≠ day2 收盘（盯市价，也不是它）
        # 卖出：day2 决策 → day3 开盘成交
        and sell["trade_date"] == d3
        and abs(sell["price"] - 7.5) < 1e-6      # = day3 开盘
        and abs(sell["price"] - 11.0) > 1e-6     # ≠ day2 收盘
    )
    return ok, [
        "600001 买入：决策日 %s → 成交日 %s（期望 %s），成交价 %.2f"
        % (d1, buy["trade_date"], d2, buy["price"]),
        "  期望 11.50（day2 开盘）；若取 T 日收盘会是 10.00、取 T+1 收盘会是 11.00",
        "600001 卖出：决策日 %s → 成交日 %s（期望 %s），成交价 %.2f"
        % (d2, sell["trade_date"], d3, sell["price"]),
        "  期望 7.50（day3 开盘）；若取 T 日收盘会是 11.00",
        "夹具里 open 与 close **刻意不同** —— 否则这条判据什么都测不出来",
    ]


def check_s6(ctx):
    """幂等：同输入连跑两次复用记录、行数不变。"""
    r1 = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        before = (store.count_rows(conn, "simulation_trade"),
                  store.count_rows(conn, "simulation_daily"))
    finally:
        conn.close()
    r2 = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        after = (store.count_rows(conn, "simulation_trade"),
                 store.count_rows(conn, "simulation_daily"))
    finally:
        conn.close()
    ok = (r1.run_id == r2.run_id and r2.reused and before == after)
    return ok, [
        "第一次 run_id=%s；第二次 %s（reused=%s）"
        % (r1.run_id, r2.run_id, r2.reused),
        "行数 trade/daily：%s → %s" % (before, after),
    ]


def check_s7(ctx):
    """命令行冒烟：qs.py simulation run/status/trades/daily/positions 退出码 0。"""
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    details = []
    ok = True
    for action in ("run", "status", "trades", "daily", "positions"):
        cmd = [sys.executable, QS_PY, "simulation", "--action", action,
               "--db", ctx.db_path]
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           env=env, timeout=120)
        ok = ok and p.returncode == 0
        details.append("qs.py simulation --action %s → 退出码 %d"
                       % (action, p.returncode))
        if p.returncode != 0:
            details.append("       stderr: %s" % (p.stderr.strip()[:300]))
    return ok, details


def check_s8(ctx):
    """落库可读回：读回 trade/position/daily 与重放结果一致。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        trades = [dict(r) for r in store.run_trades(conn, res.run_id)]
        dailies = [dict(r) for r in store.run_dailies(conn, res.run_id)]
        positions = [dict(r) for r in store.run_positions(conn, res.run_id)]
    finally:
        conn.close()
    ok = (len(trades) == len(res.trades) and len(dailies) == len(res.dailies)
          and len(positions) == len(res.positions)
          and trades[0]["ref_plan_id"].startswith("pf-sim-"))
    return ok, [
        "读回 trades %d 条 / dailies %d 条 / positions %d 条（与重放一致）"
        % (len(trades), len(dailies), len(positions)),
        "首笔成交可溯源：ref_plan_id=%s、ref_signal_id=%s"
        % (trades[0]["ref_plan_id"], trades[0]["ref_signal_id"]),
    ]


def check_s9(ctx):
    """订单对齐：每笔成交都能在组合层 portfolio_order 溯源（跳过除外）。"""
    res = run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        rows = [dict(r) for r in conn.execute("SELECT * FROM portfolio_order")]
    finally:
        conn.close()
    key_set = {(r["plan_id"], r["code"], r["side"]) for r in rows}
    missing = [(t["ref_plan_id"], t["code"], t["side"])
               for t in res.trades if (t["ref_plan_id"], t["code"], t["side"])
               not in key_set]
    ok = not missing
    return ok, [
        "组合层订单 %d 行；模拟成交 %d 笔，全部可溯源%s"
        % (len(rows), len(res.trades), "" if ok else "，缺失：%s" % missing),
    ]


def check_s10(ctx):
    """只读上游：跑完模拟后 组合层/信号层 表行数不变。"""
    conn = ctx.connect()
    try:
        before = {t: store.count_rows(conn, t) for t in UPSTREAM_TABLES}
    finally:
        conn.close()
    run_simulation(ctx.days[2], cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        after = {t: store.count_rows(conn, t) for t in UPSTREAM_TABLES}
    finally:
        conn.close()
    ok = before == after
    return ok, ["上游行数未变：%s" % (before if ok else "before=%s after=%s"
                                     % (before, after))]


def check_s12(ctx):
    """S12 九项指标落库 + 与独立重算一致（第五批）。

    ★ 从**落库后读回来**的 simulation_daily 出发，用手写循环重算
      总收益 / 年化 / 回撤 / 日胜率 / 夏普 / 总换手 / 年化换手 / n_days，
      再与 simulation_run 里落库的列逐项比 —— 不是「调用一下看它没报错」。
      （244 取模块常量：跨脚本的独立硬编码复核是批2 scripts/verify_metrics.py
        的职责；本判据验的是公式实现与落库链路。）
    """
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    try:
        row = conn.execute(
            "SELECT r.run_id, r.initial_cash, r.total_pnl_pct, r.max_drawdown, "
            "r.sharpe, r.turnover_total, r.turnover_annual, r.annual_return, "
            "r.win_rate_daily, r.n_days "
            "FROM simulation_run r JOIN (SELECT run_id, COUNT(*) n FROM simulation_daily "
            "GROUP BY run_id HAVING n >= 3) d ON d.run_id = r.run_id "
            "ORDER BY r.created_at DESC, r.run_id DESC LIMIT 1").fetchone()
        if not row:
            return False, ["夹具里没有「至少 3 个交易日」的 run，算不出指标"]
        run_id = row[0]
        init = float(row[1])
        db_total, db_mdd, db_sh = row[2], row[3], row[4]
        db_tt, db_ta, db_ann = row[5], row[6], row[7]
        db_wr, db_n = row[8], row[9]
        ds = list(conn.execute(
            "SELECT total_value, position_value FROM simulation_daily "
            "WHERE run_id=? ORDER BY trade_date", (run_id,)))
        if len(ds) < 3:
            return False, ["daily 行数太少，算不出指标：%d" % len(ds)]
        tot = [init] + [float(d[0]) for d in ds]
        pos = [0.0] + [float(d[1]) for d in ds]
        rr = [float("nan")] + [tot[i] / tot[i - 1] - 1.0 for i in range(1, len(tot))]
        ww = [0.0] + [pos[i] / tot[i] for i in range(1, len(tot))]
        n = len(rr) - 1
        vals = rr[1:]
        # 1) 权益曲线 → 2) 总收益 → 3) 精确年化（幂运算，不是线性近似）
        eq = [1.0]
        for v in vals:
            eq.append(eq[-1] * (1.0 + v))
        total = eq[-1] / eq[0] - 1.0
        ann = (1.0 + total) ** (mt.TRADING_DAYS_PER_YEAR / float(n)) - 1.0
        # 4) 最大回撤（报正数）
        peak, mdd = eq[0], 0.0
        for e in eq:
            if e > peak:
                peak = e
            mdd = max(mdd, 1.0 - e / peak)
        # 5) 夏普（RF=0、样本标准差） / 6) 胜率（R_t == 0 记负）
        mean = sum(vals) / float(n)
        std = _math.sqrt(sum((v - mean) ** 2 for v in vals) / float(n - 1))
        sh = mean / std * _math.sqrt(mt.TRADING_DAYS_PER_YEAR)
        wr = sum(1 for v in vals if v > 0) / float(n)
        # 7) 总换手 / 8) 年化换手
        prev, turn = ww[0], 0.0
        for t in range(1, len(ww)):
            turn += abs(ww[t] - prev)
            prev = ww[t]
        turn_ann = turn * mt.TRADING_DAYS_PER_YEAR / float(n)
        for name, mine, theirs, tol in (
                ("总收益", total, db_total, 1e-9),
                ("精确年化", ann, db_ann, 1e-9),
                ("最大回撤", mdd, db_mdd, 1e-9),
                ("日胜率", wr, db_wr, 1e-9),
                ("夏普", sh, db_sh, abs(sh) * 1e-6 + 1e-12),
                ("总换手", turn, db_tt, 1e-9),
                ("年化换手", turn_ann, db_ta, 1e-9)):
            if theirs is None or abs(mine - float(theirs)) > tol:
                problems.append("%s 不一致：重算 %.12f / 落库 %s" % (name, mine, theirs))
        # 9) n_days 精确相等
        if db_n is None or int(db_n) != n:
            problems.append("n_days 不一致：重算 %d / 落库 %s" % (n, db_n))
    finally:
        conn.close()
    return (not problems), (problems or [
        "九项已落库，且与「读回序列后独立重算」逐项一致（n_days=%d）" % n])


def check_s13(ctx):
    """S13 自动复核：模拟 run 收尾真的会跑独立复核；篡改报告值必须报出。

    ★ 两半都真做：前半断言复核入口给出「通过」结论；后半**真构造一次违规**
      （把落库的 sharpe 改掉）再复核，必须报 FAIL 并写
      monitor_heartbeat(layer='metrics')。全程在自检工作库上做，主库不碰。
    """
    problems = []
    conn = sqlite3.connect(ctx.db_path)
    conn.row_factory = sqlite3.Row
    try:
        run = conn.execute(
            "SELECT r.run_id, r.end_date, r.sharpe FROM simulation_run r "
            "JOIN (SELECT run_id, COUNT(*) n FROM simulation_daily GROUP BY run_id) d "
            "ON d.run_id = r.run_id "
            "WHERE r.sharpe IS NOT NULL "
            "ORDER BY d.n DESC, r.created_at DESC, r.run_id DESC LIMIT 1").fetchone()
        if run is None:
            return False, ["夹具里没有带 sharpe 的模拟 run，无法验证自动复核"]
        base = float(run["sharpe"])

        good = mcheck.verify_run(conn, "simulation", run["run_id"],
                                 trade_date=run["end_date"])
        if good.get("error"):
            problems.append("复核报工具故障：%s" % good.get("detail"))
        elif not good.get("ok"):
            problems.append("夹具数据下复核没通过：%s" % good.get("detail"))
        elif good.get("compared", 0) < 9:
            problems.append("复核只比了 %d 项，九项没比全" % good.get("compared", 0))

        conn.execute("UPDATE simulation_run SET sharpe = ? WHERE run_id = ?",
                     (base + 0.9, run["run_id"]))
        conn.commit()
        bad = mcheck.verify_run(conn, "simulation", run["run_id"],
                                trade_date=run["end_date"])
        if bad.get("ok"):
            problems.append("篡改了 sharpe 却仍然报通过 —— 复核是永远绿的")
        if not bad.get("fail_count"):
            problems.append("篡改后 fail_count 为 0，没有定位到出问题的项")
        hb = conn.execute(
            "SELECT status FROM monitor_heartbeat WHERE layer='metrics' "
            "AND trade_date=? AND last_record_id=?",
            (str(run["end_date"]), run["run_id"])).fetchone()
        if hb is None:
            problems.append("复核报出问题了，但没有写 monitor_heartbeat(layer='metrics')")
        elif hb["status"] != "missing":
            problems.append("监控记录 status 不是约定值：%s" % hb["status"])
        conn.execute("UPDATE simulation_run SET sharpe = ? WHERE run_id = ?",
                     (base, run["run_id"]))
        conn.commit()
    finally:
        conn.close()
    return (not problems), (problems or [
        "复核入口通过：%d 项在容差内" % good.get("compared", 0),
        "真构造违规：篡改 sharpe %.6f → %.6f 后复核报出，并写下 "
        "monitor_heartbeat(layer='metrics', status='missing')" % (base, base + 0.9)])


def check_s14(ctx):
    """Q19：同指纹重跑必须**整只刷新** —— 汇总跟着逐日走，多余子行不许留。

    做法是先把库里这条 run 真弄脏（汇总写死成离谱值、塞一条多余 daily、
    塞一条假成交），**先断言"确实脏了"**，再重跑，最后断言三件事：
      ① 汇总 = 从 daily 重算的值（不拿内存值自证）；
      ② 多余的 daily / trade 行被清掉（否则旧曲线会一直挂着）；
      ③ created_at 保持首跑时刻（重跑不该改历史）。
    """
    day = ctx.days[2]
    r1 = run_simulation(day, cfg=ctx.cfg, db=ctx.db_path)

    conn = ctx.connect()
    try:
        created_before = str(conn.execute(
            "SELECT created_at FROM simulation_run WHERE run_id = ?",
            (r1.run_id,)).fetchone()[0])
        # ---- 真污染 ----
        conn.execute(
            "UPDATE simulation_run SET total_value = 1.0, total_pnl = -999999.0, "
            "total_pnl_pct = -9.99, max_drawdown = 0.99, end_date = '1999-01-01', "
            "n_days = 99 WHERE run_id = ?", (r1.run_id,))
        conn.execute(
            "INSERT OR REPLACE INTO simulation_daily (run_id, trade_date, cash, "
            "position_value, total_value, pnl_float, realized_pnl, drawdown, note) "
            "VALUES (?, '1999-01-01', 0, 0, 1, 0, 0, 0.99, '脏行')", (r1.run_id,))
        conn.execute(
            "INSERT INTO simulation_trade (run_id, trade_date, code, name, side, "
            "shares, price, amount, fee, realized_pnl, ref_plan_id, ref_signal_id, "
            "reason) VALUES (?, '1999-01-01', '000000', '脏成交', 'buy', 100, 1, 100, "
            "0, NULL, 'dirty-plan', '', '脏数据')", (r1.run_id,))
        conn.commit()
        dirty = conn.execute(
            "SELECT total_pnl_pct, end_date FROM simulation_run WHERE run_id = ?",
            (r1.run_id,)).fetchone()
        dirty_days = int(conn.execute(
            "SELECT COUNT(*) FROM simulation_daily WHERE run_id = ?",
            (r1.run_id,)).fetchone()[0])
        dirty_trades = int(conn.execute(
            "SELECT COUNT(*) FROM simulation_trade WHERE run_id = ?",
            (r1.run_id,)).fetchone()[0])
    finally:
        conn.close()

    # 先证明「真的脏了」：否则后面的绿只是没测到东西（永远绿的检查值得怀疑）
    dirty_ok = (abs(float(dirty["total_pnl_pct"]) + 9.99) < 1e-12
                and str(dirty["end_date"]) == "1999-01-01"
                and dirty_days == len(r1.dailies) + 1
                and dirty_trades == len(r1.trades) + 1)

    r2 = run_simulation(day, cfg=ctx.cfg, db=ctx.db_path)

    conn = ctx.connect()
    try:
        row = conn.execute("SELECT * FROM simulation_run WHERE run_id = ?",
                           (r2.run_id,)).fetchone()
        days = list(conn.execute(
            "SELECT trade_date, total_value, drawdown FROM simulation_daily "
            "WHERE run_id = ? ORDER BY trade_date", (r2.run_id,)))
        ntrade = int(conn.execute(
            "SELECT COUNT(*) FROM simulation_trade WHERE run_id = ?",
            (r2.run_id,)).fetchone()[0])
        created_after = str(row["created_at"])
    finally:
        conn.close()

    # 汇总口径一律从 daily 重算，不读内存里的 r2 值
    last = days[-1]
    init = float(row["initial_cash"])
    exp_pct = (float(last["total_value"]) - init) / init
    exp_dd = max(float(d["drawdown"]) for d in days)

    problems = []
    if r2.run_id != r1.run_id or not r2.reused:
        problems.append("没复用同一 run：%s / %s（reused=%s）"
                        % (r1.run_id, r2.run_id, r2.reused))
    if str(row["end_date"]) != str(last["trade_date"]):
        problems.append("end_date 没跟上逐日末日：%s vs %s"
                        % (row["end_date"], last["trade_date"]))
    if abs(float(row["total_value"]) - float(last["total_value"])) > 1e-9:
        problems.append("total_value 与逐日末日不一致：%.2f vs %.2f"
                        % (row["total_value"], last["total_value"]))
    if abs(float(row["total_pnl_pct"]) - exp_pct) > 1e-12:
        problems.append("total_pnl_pct 与逐日重算不一致：%.8f vs %.8f"
                        % (row["total_pnl_pct"], exp_pct))
    if abs(float(row["max_drawdown"]) - exp_dd) > 1e-12:
        problems.append("max_drawdown 与逐日重算不一致：%.8f vs %.8f"
                        % (row["max_drawdown"], exp_dd))
    if int(row["n_days"]) != len(days):
        problems.append("n_days=%s 但 daily 有 %d 行" % (row["n_days"], len(days)))
    if len(days) != len(r2.dailies):
        problems.append("多余 daily 行没清：库里 %d 行、本次 %d 天"
                        % (len(days), len(r2.dailies)))
    if ntrade != len(r2.trades):
        problems.append("多余成交没清：库里 %d 笔、本次 %d 笔"
                        % (ntrade, len(r2.trades)))
    if created_after != created_before:
        problems.append("created_at 被改写了：%s → %s"
                        % (created_before, created_after))

    ok = dirty_ok and not problems
    details = [
        "污染后（重跑前）：total_pnl_pct=-9.99、end_date=1999-01-01、"
        "daily %d 行、trade %d 笔 → 脏得成立：%s"
        % (dirty_days, dirty_trades, "是" if dirty_ok else "否"),
        "重跑后：%.2f 元 / %.6f%% / 回撤 %.6f / %d 天（run %s，reused=%s）"
        % (row["total_value"], float(row["total_pnl_pct"]) * 100,
           float(row["max_drawdown"]), len(days), r2.run_id, r2.reused),
        "逐日重算：%.2f 元 / %.6f%% / 回撤 %.6f → 汇总与逐日一致"
        % (float(last["total_value"]), exp_pct * 100, exp_dd),
        "created_at 保持首跑时刻：%s" % created_after,
    ]
    if problems:
        details.extend(["未通过：" + p for p in problems])
    return ok, details


def check_s15(ctx):
    """Q19 另一半：账本必须跟上 run 的动作流 —— 缺的补齐、已有的绝不重复。

    背景：run 结果被同指纹重跑刷新后，账本如果还停在首跑那一刻，审计 ③ 就会
    拿组合层 11 笔订单去对账本 9 笔，判「账实不一致」。

    ★ 构造必须是「**部分缺失**」而不是「全删」：全删之后 `has_run` 为假，
    旧的「有事件就整体跳过」也会通过 —— 那样测出来的绿是假的。真实场景正是
    「账本有旧事件、缺首跑之后新增的那几条」（组合层后来补了新计划）。
    """
    day = ctx.days[2]
    r1 = run_simulation(day, cfg=ctx.cfg, db=ctx.db_path)

    conn = ctx.connect()
    try:
        def counts():
            return {str(r[0]): int(r[1]) for r in conn.execute(
                "SELECT event_type, COUNT(*) FROM audit_event WHERE run_id = ? "
                "GROUP BY event_type", (r1.run_id,))}

        def seqs():
            return [int(r[0]) for r in conn.execute(
                "SELECT seq FROM audit_event WHERE run_id = ? ORDER BY seq",
                (r1.run_id,))]

        full = counts()
        # 删掉「最后一次下单」和「最后一份计划」——真场景里这两条是后补的
        dropped = []
        for et in ("ORDER_SUBMIT", "SIGNAL"):
            hit = conn.execute(
                "SELECT seq FROM audit_event WHERE run_id = ? AND event_type = ? "
                "ORDER BY seq DESC LIMIT 1", (r1.run_id, et)).fetchone()
            if hit is not None:
                conn.execute("DELETE FROM audit_event WHERE seq = ?", (int(hit[0]),))
                dropped.append(et)
        conn.commit()
        partial = counts()
    finally:
        conn.close()

    # 先证明「真的缺了」：否则后面的绿只是没测到东西
    partial_ok = (len(dropped) == 2
                  and partial.get("ORDER_SUBMIT", 0) == full.get("ORDER_SUBMIT", 0) - 1
                  and partial.get("SIGNAL", 0) == full.get("SIGNAL", 0) - 1
                  and partial.get("ORDER_FILL", 0) == full.get("ORDER_FILL", 0))

    r2 = run_simulation(day, cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        back = counts()
        seq_list = seqs()
        not_increasing = any(b <= a for a, b in zip(seq_list, seq_list[1:]))
    finally:
        conn.close()

    r3 = run_simulation(day, cfg=ctx.cfg, db=ctx.db_path)
    conn = ctx.connect()
    try:
        again = counts()
    finally:
        conn.close()

    problems = []
    if not partial_ok:
        problems.append("污染没生效：删 %s 后为 %s（首跑 %s）" % (dropped, partial, full))
    if r2.run_id != r1.run_id or not r2.reused:
        problems.append("重跑没复用同一 run：%s" % r2.run_id)
    if back != full:
        problems.append("补齐后与首跑不一致：%s vs %s" % (back, full))
    if not_increasing:
        problems.append("该 run 的 seq 不是严格递增（有重复/倒序）")
    if again != full:
        problems.append("再跑一次事件变多了（重复追加）：%s vs %s" % (again, full))

    ok = partial_ok and not problems
    details = [
        "首跑事件：%s（共 %d 条）" % (full, sum(full.values())),
        "删掉最后 1 条 ORDER_SUBMIT + 1 条 SIGNAL → %s（缺 %s）"
        % (partial, "/".join(dropped) or "无"),
        "重跑补齐为：%s（ORDER_FILL 未翻倍）" % back,
        "第三次重跑：%s（条数不变）" % again,
        "该 run 的 seq 严格递增：%s" % ("是" if not not_increasing else "否"),
    ]
    if problems:
        details.extend(["未通过：" + p for p in problems])
    return ok, details


def main(argv=None) -> int:
    run_dir = os.path.join(_HERE, "_verify_work")
    ctx = Context(run_dir)
    print("量化系统 · 纸上模拟层自检 %s" % simulation_env.SIMULATION_VERSION)
    print("自检库：%s" % ctx.db_path)
    for note in ctx.notes:
        print("说明：%s" % note)

    checker = Checker()
    checker.run("S1", "买入成交：现金够的 buy 全部成交，持仓与现金账目正确", lambda: check_s1(ctx))
    checker.run("S2", "卖出与已实现盈亏：realized_pnl 计算正确（含费用）", lambda: check_s2(ctx))
    checker.run("S3", "现金不足跳过：跳过并在 note 里留痕", lambda: check_s3(ctx))
    checker.run("S4", "逐日盯市：次日收盘价变化 → 市值/浮盈/现金正确", lambda: check_s4(ctx))
    checker.run("S5", "回撤：价格下跌 → drawdown 与 max_drawdown 正确", lambda: check_s5(ctx))
    checker.run("S6", "幂等：同输入连跑两次复用记录、行数不变", lambda: check_s6(ctx))
    checker.run("S7", "命令行冒烟：qs.py simulation 五个 action 退出码 0", lambda: check_s7(ctx))
    checker.run("S8", "落库可读回：trade/position/daily 与重放一致", lambda: check_s8(ctx))
    checker.run("S9", "订单对齐：每笔成交都能在组合层溯源", lambda: check_s9(ctx))
    checker.run("S10", "只读上游：跑完模拟后上游表行数不变", lambda: check_s10(ctx))
    checker.run("S11", "★口径：成交价取 T+1 开盘（不是任何一天的收盘）",
                lambda: check_s11(ctx))
    checker.run("S12", "统一指标：九项落库，与独立重算逐项一致",
                lambda: check_s12(ctx))
    checker.run("S13", "自动复核：run 收尾真的会复核；篡改报告值必须报出",
                lambda: check_s13(ctx))
    checker.run("S14",
                "★幂等对称：同指纹重跑整只刷新，汇总跟逐日走、多余子行被清（Q19）",
                lambda: check_s14(ctx))
    checker.run("S15",
                "★账本跟上 run：缺的事件补齐、已有的事件不重复追加（Q19 另一半）",
                lambda: check_s15(ctx))

    report_path = os.path.join(_HERE, "verify_report.txt")
    return checker.summarize(report_path)


if __name__ == "__main__":
    sys.exit(main())
