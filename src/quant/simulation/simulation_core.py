# -*- coding: utf-8 -*-
"""纸上模拟层 · 核心算法：把组合层下单清单重放成纸面账户。

流程（run_simulation）：
    1. 读组合层全部已落库计划（portfolio_run + portfolio_order），按
       (trade_date, plan_id) 排序——同日多计划按 plan_id 字典序，保证确定性；
    2. 逐日重放：每个开市日先「开盘成交」（把上一个决策日的单按今开成交），
       再「收盘出信号/下单」，最后按当日收盘价给持仓盯市，记一日账户快照；
    3. 汇总成一次运行（simulation_run），内容指纹幂等。

★ 成交口径：**T 日收盘出信号 → T+1 开盘成交**（2026-10-16 定，契约见
  docs/时序契约_as-of与T加1.md）。拆开就是三条：
    · 下单日 = 计划决策日 T（组合层按 T 日收盘名单下的单）；
    · 成交日 = T 的下一个交易日 T+1（trade_calendar.next_trade_date）；
    · 成交价 = signal_quote 里 **T+1 当天的 open**（信号层取数时落的全池快照）。
  ★ 2026-10-24 成本统一（甲方决定二）：成交成本与终端 recSettle.ts 逐项一致 ——
    单边「佣金万2.5 + 过户万0.1 + 滑点5bp」，卖出再加「印花税0.05%」，往返合计
    0.202%。此前是「佣金万3 + 卖出印花税、无过户、无滑点」，与终端对不上。
    · 5bp 滑点是**未标定的保守估计**，按固定比例烘焙进每笔费用，**不进**
      param_guard 的 slippage_model（未标定 bps>0 会被 slippage.validate 硬拦）；
    · 成交价仍只过一次 param_guard 滑点模型（当前 bps=0，即不改价）——那套是
      「标定后才启用」的价格级滑点，与这里的成本级 5bp 是两回事，不重复扣；
    · 不再设「最低5元佣金」地板，与 recSettle 的纯百分比口径对齐。
  ★ 2026-10-23 审计修正：卖出**补记印花税 0.05%**（SELL_STAMP_DUTY_RATE）。
    A 股卖出有印花税（现征 0.05%），此前只扣佣金 → 实现收益被系统性高估。
    印花税率是写死的代码常量（随国家税率走，不是可调参数），改动走代码变更。
  两条边界情形，都不含糊：
    · T+1 还没到（> 本次重放边界）→ 该单**不成交**，只在 note 里留痕待下次重放；
    · T+1 已到但开盘涨停/跌停/停牌 → **拒绝该单并留痕**（ORDER_REJECT + 状态机
      REJECTED），不中断整个重放；T+1 查不到行情也走同一条拒单路径。
      （2026-10-27 改：旧实现缺开盘价直接抛 SimulationError，一天缺行情就能让
      整个 simulation 步骤 FAIL；且完全不判 T+1 涨跌停，一字涨停也照样成交。）
    · 可成交性口径：T+1 **开盘价**是否封在涨停（买）/跌停（卖）、成交量是否为 0。
      与信号层的 T 日收盘判定（tradability.assess）分开，两者回答的问题不同。

定价规则（盯市，写死，保证可复核）：
    当日价 = signal_row.close（信号层名单当日收盘价）
             → 查不到：沿用最近一次已知价（note 注明「沿用前价」）
             → 再没有：用成交价/参考价（note 注明「无行情，按参考价估」）
    ※ 盯市口径未改，仍是「当日收盘价」；本次只改**成交价**的取数时点。

时序纪律（第三批·时序哨兵）：
    决策入口先做 as-of 硬断言——每份计划引用的行情（其 signal_run_id 指向的
    signal_row.trade_date）最大日期不得超过该计划的决策日 plan['trade_date']，
    越界直接抛 FutureDataError。契约原文见 docs/时序契约_as-of与T加1.md。

不接券商、不碰真钱、只读上游三层的表——这是本层与执行层之间不可逾越的边界。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import sqlite3
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import simulation_env
import simulation_store as store
from simulation_env import SIMULATION_VERSION

# ── 成交成本（2026-10-24 统一到终端 recSettle 口径，甲方决定二）────────────────
# 模拟账户的费用从此与终端结算 recSettle.ts 逐项一致：单边「佣金万2.5 + 过户万0.1
# + 滑点5bp」，卖出再加「印花税0.05%」。往返合计 0.202%（= recSettle.ROUND_TRIP_COST）。
#   佣金 0.00025（万2.5）× 2 = 0.00050
#   过户 0.00001（万0.1）× 2 = 0.00002
#   滑点 0.00050（ 5bp ）× 2 = 0.00100
#   印花 0.00050（卖出单边）   = 0.00050
#                             ---------
#                         往返 0.00202 = 0.202%
# ★ 佣金率/过户率/印花率是写死的代码常量（随国家费率走，不是可调参数）；
#   ★ 5bp 滑点定性为「未标定的保守估计」——**不进** param_guard 的 slippage_model
#     （那个模型要 calibrated=true 且 n≥300 才允许 bps>0，未标定会被 slippage.validate
#     硬拦）。这里按固定比例烘焙进每笔费用，是保守估计、不是标定值。
#   ★ 不再设「最低5元佣金」地板：recSettle 是纯百分比口径，模拟要对齐它就不单设地板
#     （对大额单影响可忽略；这是与终端一致换来的口径简化）。
COMMISSION_RATE = 0.00025      # 佣金：万2.5（原万3，2026-10-24 对齐 recSettle）
TRANSFER_RATE = 0.00001        # 过户费：万0.1（2026-10-24 新增）
SLIPPAGE_RATE = 0.00050        # 滑点：5bp（未标定的保守估计，不进 param_guard）

# 卖出印花税（2026-10-23 审计修正，费率不变）：A 股卖出征收，现率 0.05%（2023-08-28 起）。
# 写死的代码常量——税率随国家政策走、不随策略调，不该做成配置项；
# 改它 = 改费用口径 = 走代码变更 + 自检期望值同步更新（verify_simulation S1/S2/S4/S5）。
SELL_STAMP_DUTY_RATE = 0.0005

# 审计账本层（第一批）：本层跑完必须把这一趟发生的动作记成 append-only 事件流，
# 再由账本独立重放出终态账户做账实一致校验。路径由 simulation_env.ensure_paths()
# 挂好，这里直接平铺导入。
import audit_env
import audit_store as aud_store
import audit_replay as aud_replay

# 订单状态机（第二批建表，任务卡 103 活2 接线）：模拟重放里的每一笔订单
# 从此走状态机流转 —— 下单 PENDING → 成交 FILLED / 现金不足或无持仓 REJECTED。
# 只走模拟，不接券商（红线：execution/ 保持 stub）。
import order_state as ostate

# 可成交性判定（2026-10-27）：T+1 开盘成交前必须过「开盘涨停买不进 /
# 开盘跌停卖不出 / 停牌」这一关。与信号层的 T 日收盘判定共用同一份涨跌停规则。
import tradability as td
from types import SimpleNamespace

# 时序哨兵（第三批）：as-of 契约的公共守卫（异常类与信号层是同一个）。
# 契约原文见 docs/时序契约_as-of与T加1.md。
# 第四批（Q8）：守卫分两层，两层的结论都要留痕 —— 这里用的是第一层（决策入口快扫），
# 每次重放结束往 timing_guard_log 写一条 layer='runtime'；第二层（每日收盘逐根全量）
# 由 qs.py timing-sweep 负责。
from quant.core.timing_guard import ensure_decision_as_of as _ensure_decision_as_of
from quant.core.timing_guard import init_log_schema as _tg_init_log
from quant.core.timing_guard import log_check as _tg_log
from quant.core.timing_guard import LAYER_RUNTIME as _TG_RUNTIME

# 统一指标模块（第五批）：九项指标的**唯一定义处**。本层只调用它，不自己再算一遍
# —— 同一个词在两处各算各的，早晚对不上。与信号层回测用的是同一个模块。
from quant import metrics as mt

# 独立指标复核守卫（第五批·批2）：把 scripts/verify_metrics.py（另一份实现）
# 挂在每次模拟收尾，超容差就把该 run 标记异常写 monitor_heartbeat(layer='metrics')。
from quant.core import metrics_check as metrics_check_mod

# 参数管控（第六批）：模拟每次运行前校验受管控参数，绕过入口改过就拒绝开跑。
from quant.core import param_guard as pguard
from quant.core import slippage as slip_mod

_CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))


class SimulationError(Exception):
    """纸上模拟层业务异常。"""


@dataclass
class SimResult:
    """一次模拟运行的可展示结果。"""

    run_id: str = ""
    start_date: str = ""
    end_date: str = ""
    initial_cash: float = 0.0
    plan_count: int = 0
    trade_count: int = 0
    skipped_count: int = 0
    skipped_buy: int = 0
    skipped_sell: int = 0
    end_cash: float = 0.0
    position_value: float = 0.0
    total_value: float = 0.0
    total_pnl: float = 0.0
    total_pnl_pct: float = 0.0
    max_drawdown: float = 0.0
    # 统一指标模块（第五批）：与信号层回测同一套公式（metrics 模块是唯一定义处）。
    # NaN = 数学上无定义（样本不足 / 零波动），落库为 NULL。
    sharpe: float = float("nan")
    turnover_total: float = 0.0
    turnover_annual: float = float("nan")
    n_days: int = 0
    # 批2 再补三项（为了让九项逐项有落库对照物，独立复核才比得动）。
    # total_pnl_pct 本来就是「总收益」那一项，不必再存一遍。
    annual_return: float = float("nan")
    win_rate_daily: float = float("nan")
    fingerprint: str = ""
    reused: bool = False
    note: str = ""
    # 审计账本（第一批）：本次运行的账实一致校验结论。
    #   {'run_id', 'appended', 'passed', 'fail_count', 'failed_names',
    #    'replayed_cash', 'checks', 'detail'}
    audit: dict = field(default_factory=dict)
    # ref_price 定价时点对账（任务卡 103 活2）：决策日收盘参考价 vs T+1 开盘成交价。
    ref_price_check: dict = field(default_factory=dict)
    # 独立指标复核（第五批·批2）：回测/模拟同一份复核脚本给出的结论。
    metrics_check: dict = field(default_factory=dict)
    trades: List[dict] = field(default_factory=list)
    positions: List[dict] = field(default_factory=list)
    dailies: List[dict] = field(default_factory=list)


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def run_simulation(trade_date: Optional[str] = None, *,
                   cfg: Optional[dict] = None, db: Optional[str] = None,
                   quiet: bool = False) -> SimResult:
    """跑一次纸上模拟并落库。trade_date 不填 = 重放全部已落库计划。

    落库之后**自动**做一次审计记账 + 账实一致六项自检（第一批）：
    账本里没有这一趟事件就补记，然后从账本独立重放出终态账户与
    simulation 表逐分逐股比对；任一项不过就把该 run 标记异常写进监控层。
    校验结论落在 audit_verify，异常还会写 monitor_heartbeat(layer=audit)。
    """
    cfg = cfg if cfg is not None else simulation_env.load_cfg()
    db_path = simulation_env.resolve_db(cfg, db)
    conn = store.connect(db_path)
    try:
        store.init_schema(conn)
        ostate.init_schema(conn)             # 订单状态机表（order_status，幂等建表）
        pguard.guard_params("simulation", cfg=cfg, conn=conn)
        # 执行成本：滑点模型与基线同源（守卫刚校验过它没被绕过入口改过）。
        # 默认 bps=0 —— 这时 apply_price 原样返回，成交价仍是 T+1 开盘价且不做任何乘法，
        # 保证「零滑点」与改造前的结果逐位一致。
        slip_model = slip_mod.validate(pguard.resolve_params(cfg=cfg)["slippage_model"])
        # 读上游：组合层计划 + 订单（只读，绝不写）
        import portfolio_store as pstore
        pstore.init_schema(conn)
        plans = _load_plans(conn, trade_date)
        if not plans:
            raise SimulationError(
                "组合层还没有落库的计划，先跑 python qs.py portfolio 再模拟。")
        sim = _replay(conn, plans, cfg, trade_date, slip_model=slip_model)
        result = _persist(conn, sim)
        try:
            result.audit = _record_audit(conn, result.run_id, sim)
        except Exception as exc:                  # 记账失败不能吞掉本次模拟结果
            result.audit = {
                "run_id": result.run_id, "passed": False,
                "fail_count": 1,
                "failed_names": ["审计记账未完成"],
                "detail": "%s: %s" % (type(exc).__name__, exc),
            }
        # 落库之后**自动**跑一次独立指标复核（第五批·批2）：复核脚本
        # （scripts/verify_metrics.py）用另一份实现把九项重算一遍，与刚落的
        # 报告值逐项比；超容差 → 该 run 标记异常写 monitor_heartbeat(layer='metrics')。
        # ⚠️ 复核工具自己崩了不该把这次模拟搞挂 —— verify_run 内部吞异常，
        #    只把结论（含 error）返回，由 CLI 展示。
        result.metrics_check = metrics_check_mod.verify_run(
            conn, "simulation", result.run_id, trade_date=result.end_date)
        return result
    finally:
        conn.close()


def _event_key(ev: dict) -> tuple:
    """事件的幂等键：一笔订单 / 一份计划只该在账本里出现一次。"""
    t = str(ev.get("event_type") or "")
    p = ev.get("payload") or {}
    if t == "SIGNAL":
        return (t, str(p.get("plan_id") or ""))
    if t in ("ORDER_SUBMIT", "ORDER_FILL"):
        return (t, str(p.get("order_id") or ""))
    return (t, "")          # SNAPSHOT 之类：每个 run 一条，按类型唯一


def _append_missing_events(conn, run_id: str, events) -> int:
    """把账本补齐到「这次 run 的完整动作流」：已存在的跳过，缺的追加。

    为什么不能「has_run 就整体跳过」：同指纹重跑会刷新 run 的结果
    （simulation_store.save_run 整只覆盖），账本却停在首跑那一刻。后来组合层
    补出新计划时，run 多出 SIGNAL / ORDER_SUBMIT，账本没有 —— 审计 ③ 就拿
    组合层 11 笔订单去对账本 9 笔，判「账实不一致」（Q19 的另一半）。

    **append-only 不破**：只追加缺的事件，不改不删已有事件。同一条
    ORDER_FILL 不会被追加两次（否则重放会把钱算两遍）。
    """
    have = set()
    for row in conn.execute("SELECT event_type, payload FROM audit_event "
                            "WHERE run_id = ?", (str(run_id),)):
        raw = row["payload"] if hasattr(row, "keys") else row[1]
        try:
            payload = json.loads(raw) if raw else {}
        except (TypeError, ValueError):
            payload = {}
        etype = row["event_type"] if hasattr(row, "keys") else row[0]
        have.add(_event_key({"event_type": etype, "payload": payload}))
    appended = 0
    for ev in events:
        key = _event_key(ev)
        if key in have:
            continue
        aud_store.append(ev["event_type"], run_id, ev["payload"], conn=conn)
        have.add(key)
        appended += 1
    return appended


def _record_audit(conn, run_id: str, sim: dict) -> dict:
    """把这一趟的动作记进审计账本，再从账本重放校验（六项）。

    幂等：同一条事件（按订单号 / 计划号判定）不会重复追加 —— 重跑模拟
    不会把成交记两遍，但**会**把首跑之后新增的下单 / 信号事件补齐（见
    `_append_missing_events`）。
    """
    aud_store.init_schema(conn)
    appended = _append_missing_events(conn, run_id, sim.get("events") or [])

    checks = aud_replay.run_verification(conn, run_id)
    verdict = aud_replay.summarize(checks)
    replayed_cash = 0.0
    try:
        replayed_cash = round(float(aud_replay.replay(conn, run_id).cash), 2)
    except aud_replay.AuditReplayError:
        pass
    detail = ("账实一致：六项全过（现金与逐只持仓都能从账本重建）"
              if verdict["passed"]
              else "账实不一致，未通过：" + "、".join(verdict["failed_names"]))
    sim_row = conn.execute("SELECT end_cash FROM simulation_run WHERE run_id = ?",
                           (str(run_id),)).fetchone()
    aud_store.record_verify(conn, {
        "run_id": str(run_id),
        "verified_at": aud_store.now_iso_utc(),
        "audit_version": audit_env.AUDIT_VERSION,
        "event_count": aud_store.count_events(conn, run_id),
        "passed": 1 if verdict["passed"] else 0,
        "fail_count": verdict["fail_count"],
        "replayed_cash": replayed_cash,
        "end_cash": float(sim_row["end_cash"]) if sim_row else 0.0,
        "checks_json": json.dumps(
            [{"name": n, "passed": bool(ok), "detail": d} for n, ok, d in checks],
            ensure_ascii=False),
        "detail": detail,
    })
    # 通过写 ok、不通过写 missing —— 心跳是当前状态，不是「只报坏消息」
    _mark_run_state(conn, run_id, sim["end_date"],
                    "ok" if verdict["passed"] else "missing", detail)
    return {
        "run_id": str(run_id), "appended": appended, "passed": verdict["passed"],
        "fail_count": verdict["fail_count"], "failed_names": verdict["failed_names"],
        "replayed_cash": replayed_cash, "checks": checks, "detail": detail,
    }


def _mark_run_state(conn, run_id: str, trade_date: str, status: str,
                    detail: str) -> None:
    """把该 run 的账实一致性状态写进监控层（通过写 ok、不一致写 missing）。

    落点：monitor_heartbeat(layer='audit')。monitor_heartbeat 主键是
    (layer, trade_date)、layer 无取值约束，加一层不需要动既有表结构。
    ⚠️ status 现有三档 ok/missing/skip 没有「异常」档，这里用 missing 表示
    「该日审计未通过 / 没有通过记录」；语义将就之处已写进交付文档疑问清单。

    ★ 通过也要写 ok（2026-10-17 卡④）：心跳表是 UPSERT 的「当前状态」，
    只在失败时写会让一次历史失败永久挂在那里 —— Q19 修好之后看板仍显示
    「账实不一致」，就是没人把 ok 写回去。
    """
    try:
        import monitor_store as mstore
        mstore.init_schema(conn)
        conn.execute(
            "INSERT INTO monitor_heartbeat (layer, trade_date, status, "
            "last_record_id, detail) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(layer, trade_date) DO UPDATE SET "
            "status=excluded.status, last_record_id=excluded.last_record_id, "
            "detail=excluded.detail",
            ("audit", str(trade_date), str(status), str(run_id), str(detail)))
        conn.commit()
    except Exception:
        # 监控层写不进去不该把校验本身搞挂：结论已经落在 audit_verify 里了。
        pass


# ---------------------------------------------------------------------------
# 内部实现
# ---------------------------------------------------------------------------
def _load_plans(conn, trade_date: Optional[str]) -> List[dict]:
    """读组合层全部计划与订单，按 (trade_date, plan_id) 排序。"""
    sql = "SELECT * FROM portfolio_run"
    args: List[object] = []
    if trade_date:
        sql += " WHERE trade_date <= ?"
        args.append(str(trade_date))
    sql += " ORDER BY trade_date, plan_id"
    rows = conn.execute(sql, args).fetchall()
    plans = []
    for r in rows:
        orders = [dict(o) for o in conn.execute(
            "SELECT * FROM portfolio_order WHERE plan_id = ? "
            "ORDER BY CASE side WHEN 'sell' THEN 0 ELSE 1 END, code",
            (r["plan_id"],))]
        plans.append({**dict(r), "orders": orders})
    return plans


def _initial_cash(cfg: dict, plans: Sequence[dict]) -> float:
    """初始资金：优先配置「运行.模拟资金」，否则用第一份计划的资金规模。"""
    try:
        from quant.core.config import get
        v = get(cfg, "运行.模拟资金", None)
        if v:
            return float(v)
    except Exception:
        pass
    if plans:
        return float(plans[0].get("cash") or 0.0)
    return 200000.0   # 兜底同「运行.模拟资金」；2026-11-02 甲方统一 20 万（原 10 万）


def _signal_quote_dates(conn, signal_run_id) -> List[str]:
    """一份计划「决策时引用了哪些日期的行情」。

    计划本身只记 signal_run_id（用的是哪份信号名单），名单明细落在 signal_row
    （run_id, trade_date, ...）。这里把该名单引用的全部行情日期取出来交给守卫。
    run_id 为空 / 表还没建 → 返回空列表（没有可引用的东西，自然无从违规）。
    """
    rid = str(signal_run_id or "").strip()
    if not rid:
        return []
    try:
        rows = conn.execute(
            "SELECT DISTINCT trade_date FROM signal_row WHERE run_id = ?",
            (rid,)).fetchall()
    except sqlite3.OperationalError:          # 极简自检库可能没建 signal_row
        return []
    return sorted({str(r[0]) for r in rows if r[0]})


def _next_open_day(conn, day: str) -> str:
    """某个交易日的**下一个**交易日（T+1）。取不到返回空串。

    优先用交易日历里的 next_trade_date（日历同步时就填好了）；
    那一列为空时现算 `MIN(cal_date) WHERE cal_date > day AND is_open = 1`。
    返回空串 = 「日历里没有更晚的开市日」，调用方按「T+1 还没到」处理。
    """
    d = str(day or "").strip()
    if not d:
        return ""
    try:
        row = conn.execute(
            "SELECT next_trade_date FROM trade_calendar "
            "WHERE cal_date = ? AND is_open = 1", (d,)).fetchone()
        if row is not None and row["next_trade_date"]:
            return str(row["next_trade_date"])
        row = conn.execute(
            "SELECT MIN(cal_date) AS d FROM trade_calendar "
            "WHERE is_open = 1 AND cal_date > ?", (d,)).fetchone()
    except sqlite3.OperationalError:
        return ""
    return str(row["d"]) if row is not None and row["d"] else ""


def _guard_plan_as_of(conn, plans: Sequence[dict],
                      where: str = "模拟盘决策（simulation_core._replay）") -> None:
    """模拟盘 runner 的**决策入口** as-of 硬断言（第三批）。

    对每一份计划：
      · 决策日 T = plan['trade_date']（组合层就是按 T 日收盘名单做的决定）；
      · 这份决策引用的行情 = 它所指信号名单里落库的逐日行情（signal_row.trade_date）。
    只要引用了晚于 T 的行情，立刻抛 FutureDataError —— 硬错误，不吞、不跳过、不降级。

    这里只查「决策引用了什么」，不参与任何计算，也不改任何业务口径。
    第四批（Q8）：无论通过还是抛错，结论都要留一条痕到 timing_guard_log(layer='runtime')
    —— 没留痕的检查，事后无法自证它跑过。
    """
    days: List[str] = []
    checked = 0
    violations: List[str] = []
    try:
        for plan in plans:
            t = str(plan.get("trade_date") or "")
            dates = _signal_quote_dates(conn, plan.get("signal_run_id"))
            days.append(t)
            checked += len(dates)
            try:
                _ensure_decision_as_of(
                    t, dates,
                    where="%s 计划 %s（信号 %s）" % (where, plan.get("plan_id"),
                                                    plan.get("signal_run_id") or "无"))
            except Exception as exc:
                violations.append("%s：%s" % (plan.get("plan_id"), exc))
                raise
    finally:
        _log_runtime_guard(conn, where, days, checked, violations)


def _log_runtime_guard(conn, where: str, days: Sequence[str], checked: int,
                       violations: Sequence[str]) -> None:
    """把决策入口这次 as-of 检查的结论留痕（layer='runtime'）。

    留痕本身失败（比如库只读）不应该盖掉主流程 —— 它只是记录。
    但**检查结果**（含违规）必须先于异常写进去，所以本函数在 finally 里被调用。
    """
    try:
        _tg_init_log(conn)
        _tg_log(conn, _TG_RUNTIME, where, decision_days=len(set(days)),
                checked_bars=int(checked), violations=list(violations),
                detail="决策入口快扫（每只票只比最后一根 K 线；逐根全量由 timing-sweep 负责）")
    except Exception:
        pass


def _replay(conn, plans: Sequence[dict], cfg: dict,
            end_boundary: Optional[str] = None,
            slip_model=None) -> dict:
    """核心重放：按区间内每个开市日循环——有订单先成交，再盯市记一日快照。

    区间 = 最早一份计划日 ~ 最晚边界。边界默认是「最近一个开市日」：
    即使后面几天组合层没出新清单，持仓也要继续按收盘价盯市，这样才能
    形成完整净值曲线（换仓周期内每一天都有记录）。
    """
    # ★ 决策入口 as-of 哨兵（第三批）：先验「这些计划引用的行情没有越过各自的决策日」，
    #   再动手重放。放在最前面是有意的——宁可一笔都不成交，也不要用未来数据成交。
    _guard_plan_as_of(conn, plans)

    initial_cash = _initial_cash(cfg, plans)
    cash = initial_cash
    # 持仓账：code -> dict(shares, cost_price, open_date, name)
    positions: Dict[str, dict] = {}
    last_prices: Dict[str, float] = {}
    realized_total = 0.0
    peak = initial_cash
    max_dd = 0.0
    trades: List[dict] = []
    dailies: List[dict] = []
    skipped_notes: List[str] = []
    skipped_buy = 0          # 买入被跳过（现金不足）笔数
    skipped_sell = 0         # 卖出被跳过（无持仓）笔数
    # 审计事件流（第一批）：这一趟做了什么，按发生顺序攒在这里，落库后写进
    # 审计账本。注意它只记录**对账需要的事实**，不参与本层的任何计算。
    events: List[dict] = []
    start_date = plans[0]["trade_date"]
    if end_boundary:
        end_date = str(end_boundary).strip()[:10]
    else:
        row = conn.execute(
            "SELECT MAX(cal_date) AS d FROM trade_calendar WHERE is_open = 1 "
            "AND cal_date <= ?",
            (dt.datetime.now(_CAPTURED_TZ).strftime("%Y-%m-%d"),)).fetchone()
        end_date = row["d"] if row and row["d"] else plans[-1]["trade_date"]
    if end_date < start_date:
        end_date = start_date

    # 审计事件 #1：初始账户快照。重放的起算点就靠这一条（cash=initial_cash、持仓空）。
    events.append({
        "event_type": "SNAPSHOT",
        "payload": {
            "kind": "initial",
            "run_start": start_date, "run_end": end_date,
            "initial_cash": round(initial_cash, 2),
            "cash": round(initial_cash, 2),
            "positions": {},
            "note": "模拟开始前的账户状态（本轮重放的起算点）",
        },
    })

    # ---- 订单分组：★按「成交日」挂单，不是按决策日 ----
    # 计划决策日 T 出的单，在 T 的下一个交易日 T1 开盘成交。所以同一批订单
    # 会出现在两个日子里，各管一件事：
    #   · orders_by_submit_day[T]  → T 日收盘「下单」（只发 ORDER_SUBMIT 事件）
    #   · orders_by_exec_day[T1]   → T1 日开盘「成交」（动钱、动持仓、发 ORDER_FILL）
    # 同一交易日多份计划按 plan_id 顺序处理，保证确定性。
    orders_by_exec_day: Dict[str, list] = {}
    orders_by_submit_day: Dict[str, list] = {}
    plans_by_day: Dict[str, list] = {}
    pending_orders: List[dict] = []      # T+1 超出重放边界的单：不成交，只留痕
    ref_devs: List[dict] = []            # ref_price（决策日收盘参考价）vs 成交价偏差

    def _sync_fill(order_id: str, o: dict, price: float, day: str,
                   partial: bool = False) -> None:
        """成交后的状态机同步 + ref_price 定价时点对账（§10.2 挂账核销）。

        ref_price 是**下单时**的参考价（决策日 T 收盘），成交价是 T+1 开盘（可
        再过滑点）——定价时点不同是「T+1 成交」口径的必然结果，差额在这里逐笔
        对账留痕（偏差 ≥5% 的单进 skipped_notes），不改任何一方的数值。
        """
        ostate.sync_replay_status(
            conn, order_id, ostate.STATUS_FILLED,
            plan_id=o["ref_plan_id"], code=o["code"], side=o["side"],
            reason="成交 @%.4f%s" % (price, "（部分成交）" if partial else ""))
        try:
            ref = float(o.get("ref_price") or 0.0)
        except (TypeError, ValueError):
            ref = 0.0
        if ref > 0:
            dev = round((price - ref) / ref, 6)
            ref_devs.append({"order_id": order_id, "side": o["side"],
                             "ref_price": ref, "fill_price": round(price, 4),
                             "dev": dev, "exec_date": day})
    for plan in plans:
        t = str(plan["trade_date"])
        ref_signal = plan.get("signal_run_id") or ""
        plans_by_day.setdefault(t, []).append(plan)
        t1 = _next_open_day(conn, t)
        for o in plan["orders"]:
            item = {**o, "ref_plan_id": plan["plan_id"], "ref_signal_id": ref_signal,
                    "decision_date": t, "exec_date": t1,
                    "fee_rate": plan.get("fee_rate"), "min_fee": plan.get("min_fee")}
            orders_by_submit_day.setdefault(t, []).append(item)
            if not t1 or t1 > end_date:
                pending_orders.append(item)      # 还没到成交日：挂起
                continue
            orders_by_exec_day.setdefault(t1, []).append(item)

    # 区间内每个开市日都要盯市（哪怕那天组合层没出新清单）
    open_days = [r[0] for r in conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE is_open = 1 "
        "AND cal_date BETWEEN ? AND ? ORDER BY cal_date",
        (start_date, end_date))]
    if not open_days:
        raise SimulationError("区间 %s ~ %s 里没有任何开市日"
                              % (start_date, end_date))

    # 每天收盘价表（信号层当日名单），一次读全
    closes_by_day: Dict[str, Dict[str, Tuple[str, float]]] = {}
    for r in conn.execute("SELECT trade_date, code, name, close FROM signal_row"):
        day = r["trade_date"]
        if r["close"] is None:
            continue
        closes_by_day.setdefault(day, {})[r["code"]] = (r["name"] or "", float(r["close"]))

    # T+1 开盘价表（signal_quote：信号层取数时落的**全池**当日快照）。
    # 这是改口径后新引入的取数路径 —— 成交价取自这里，不再是 signal_row.close。
    opens_by_day: Dict[str, Dict[str, Tuple[str, float]]] = {}
    try:
        for r in conn.execute("SELECT trade_date, code, name, open FROM signal_quote"):
            if r["open"] is None:
                continue
            opens_by_day.setdefault(r["trade_date"], {})[r["code"]] = (
                r["name"] or "", float(r["open"]))
    except sqlite3.OperationalError:      # 老库还没建这张表：留空，成交时会明确报错而不是瞎猜
        opens_by_day = {}

    # T+1 全字段快照（open/high/low/close/volume）：成交前要判「开盘是否涨停/跌停/停牌」。
    # 老库/降级行情只有 open 也能跑：缺的字段按「无法判断」处理，不凭空拒绝。
    quotes_by_day: Dict[str, Dict[str, dict]] = {}
    try:
        for r in conn.execute(
                "SELECT trade_date, code, name, open, high, low, close, volume "
                "FROM signal_quote"):
            if r["open"] is None:
                continue
            quotes_by_day.setdefault(str(r["trade_date"]), {})[str(r["code"])] = dict(r)
    except sqlite3.OperationalError:
        quotes_by_day = {}
    _quote_days = sorted(quotes_by_day)
    _prev_close_cache: Dict[Tuple[str, str], Optional[float]] = {}

    def _prev_close_for(code: str, day: str) -> Optional[float]:
        """成交日之前「最近一个可得收盘价」，用来算涨跌停。

        优先取 signal_quote 的前一有行情日；再退回 signal_row 的收盘。
        都取不到返回 None —— assess_open 会按「算不出涨跌停」放行并留痕，
        不拿成本价/前价假装是真实前收。
        """
        key = (code, day)
        if key in _prev_close_cache:
            return _prev_close_cache[key]
        prev_days = [d for d in _quote_days if d < day]
        if prev_days:
            q = (quotes_by_day.get(prev_days[-1]) or {}).get(code)
            if q and q.get("close") is not None:
                val = float(q["close"])
                _prev_close_cache[key] = val
                return val
        prev_days = sorted(d for d in closes_by_day if d < day)
        if prev_days:
            hit = (closes_by_day.get(prev_days[-1]) or {}).get(code)
            if hit:
                val = float(hit[1])
                _prev_close_cache[key] = val
                return val
        _prev_close_cache[key] = None
        return None

    for day in open_days:
        # ----（1）开盘：成交「上一个决策日下的、今天开盘执行」的单 ----
        # 今天动钱、动持仓，也发 ORDER_FILL；下单事件早在上一个决策日就发过了。
        for o in orders_by_exec_day.get(day, []):
            code = o["code"]
            side = o["side"]
            shares = int(o["shares"])
            reason = o.get("reason") or ""
            order_id = "%s|%s|%s" % (o["ref_plan_id"], code, side)
            # ★ 成交价 = T+1 开盘价（signal_quote 的 day.open）。
            #   成交前先判「开盘涨停买不进 / 开盘跌停卖不出 / 停牌」：
            #   T 日收盘的可成交判定（tradability.assess）不能代替它——
            #   T 日没涨停、T+1 一字涨停的票，旧实现照样按开盘价成交，收益是虚的。
            q = (quotes_by_day.get(day) or {}).get(code)
            if q is None:
                old = (opens_by_day.get(day) or {}).get(code)
                if old is not None:
                    q = {"name": old[0], "open": old[1], "high": None,
                         "low": None, "close": old[1], "volume": None}
            if q is None:
                reason_missing = ("成交日 %s 查不到行情（signal_quote 没有 %s/%s），"
                                  "本单拒绝并留痕" % (day, day, code))
                if side == "buy":
                    skipped_buy += 1
                else:
                    skipped_sell += 1
                skipped_notes.append("%s %s %s %d 股：%s"
                                     % (day, code, side, shares, reason_missing))
                events.append(_reject_event(order_id, code, side, shares, day,
                                            reason_missing, None, None))
                ostate.sync_replay_status(
                    conn, order_id, ostate.STATUS_REJECTED,
                    plan_id=o["ref_plan_id"], code=code, side=side,
                    reason=reason_missing)
                continue
            prev_close = _prev_close_for(code, day)
            ok, _ucode, ureason = td.assess_open(
                SimpleNamespace(open=q.get("open"), high=q.get("high"),
                                low=q.get("low"), close=q.get("close"),
                                volume=q.get("volume")),
                prev_close, code, q.get("name") or "", side)
            if not ok:
                reason_t1 = ("%s（成交日 %s 开盘 %.4f，前收 %s）"
                             % (ureason, day, float(q.get("open") or 0.0),
                                "%.4f" % prev_close if prev_close is not None else "缺"))
                if side == "buy":
                    skipped_buy += 1
                else:
                    skipped_sell += 1
                skipped_notes.append("%s %s %s %d 股：%s"
                                     % (day, code, side, shares, reason_t1))
                events.append(_reject_event(order_id, code, side, shares, day,
                                            reason_t1, None, None))
                ostate.sync_replay_status(
                    conn, order_id, ostate.STATUS_REJECTED,
                    plan_id=o["ref_plan_id"], code=code, side=side,
                    reason=reason_t1)
                continue
            price = float(q["open"])
            # ★ 滑点只在这里生效：成交价的**最终**一次修正，之前/之后都不许再动价。
            #   买入向上偏、卖出向下偏（方向由 side 决定，不靠正负号）。
            price = slip_mod.apply_price(price, side, slip_model)
            # 成交额与手续费按**实际成交价**重算。成本口径 2026-10-24 统一到终端
            # recSettle：单边佣金万2.5 + 过户万0.1 + 滑点5bp（未标定保守估计），
            # 卖出再加印花税0.05%；往返合计 0.202%（= recSettle.ROUND_TRIP_COST）。
            # 佣金率等是写死的代码常量，不再读 plan 的 fee_rate/min_fee —— 模拟账户
            # 与终端必须收同一笔钱，「按各自配置各收各的」正是要对齐掉的口径漂移。
            amount = round(price * shares, 2)
            # 费用 = 佣金万2.5 + 过户万0.1 + 滑点5bp（各单边）+ 卖出印花税0.05%（仅卖出侧）。
            fee = (round(amount * (COMMISSION_RATE + TRANSFER_RATE + SLIPPAGE_RATE)
                         + (amount * SELL_STAMP_DUTY_RATE if side == "sell" else 0.0), 2)
                   if amount > 0 else 0.0)
            if side == "buy":
                total_cost = amount + fee
                if total_cost > cash + 1e-6:
                    skipped_buy += 1
                    skipped_notes.append("%s %s 买 %d 股现金不足（需 %.2f / 有 %.2f）"
                                         % (day, code, shares, total_cost, cash))
                    events.append(_reject_event(order_id, code, side, shares, day,
                                                "现金不足", total_cost, cash))
                    ostate.sync_replay_status(
                        conn, order_id, ostate.STATUS_REJECTED,
                        plan_id=o["ref_plan_id"], code=code, side=side,
                        reason="现金不足（需 %.2f / 有 %.2f）" % (total_cost, cash))
                    continue
                cash -= total_cost
                old = positions.get(code)
                if old:
                    old_shares = old["shares"]
                    new_shares = old_shares + shares
                    old["cost_price"] = (old["cost_price"] * old_shares
                                         + amount + fee) / new_shares
                    old["shares"] = new_shares
                else:
                    positions[code] = {
                        "shares": shares,
                        "cost_price": (amount + fee) / shares,
                        "open_date": day,          # 建仓日 = 成交日（T+1），不是决策日
                        "name": (q.get("name") or _name_of(closes_by_day, day, code) or reason),
                    }
                trades.append({
                    "trade_date": day, "code": code, "name": positions[code]["name"],
                    "side": "buy", "shares": shares, "price": price,
                    "amount": amount, "fee": fee, "realized_pnl": None,
                    "ref_price": (float(o.get("ref_price")) if o.get("ref_price") is not None else None),
                    "fill_price": round(price, 4),
                    "ref_plan_id": o["ref_plan_id"],
                    "ref_signal_id": o["ref_signal_id"], "reason": reason,
                })
                events.append(_fill_event(order_id, code, "buy", shares, price,
                                          amount, fee, day, o["ref_plan_id"]))
                _sync_fill(order_id, o, price, day)
            elif side == "sell":
                pos = positions.get(code)
                if not pos or pos["shares"] <= 0:
                    skipped_sell += 1
                    skipped_notes.append("%s %s 卖 %d 股但无持仓，跳过"
                                         % (day, code, shares))
                    events.append(_reject_event(order_id, code, side, shares, day,
                                                "无持仓", None, None))
                    ostate.sync_replay_status(
                        conn, order_id, ostate.STATUS_REJECTED,
                        plan_id=o["ref_plan_id"], code=code, side=side,
                        reason="卖出但无持仓")
                    continue
                sell_shares = min(shares, pos["shares"])
                realized = (price - pos["cost_price"]) * sell_shares - fee
                cash += sell_shares * price - fee
                pos["shares"] -= sell_shares
                if pos["shares"] == 0:
                    pos["status"] = "closed"
                    pos["close_date"] = day
                    pos["close_price"] = price
                    pos["realized_pnl"] = round(realized, 4)
                trades.append({
                    "trade_date": day, "code": code, "name": pos["name"],
                    "side": "sell", "shares": sell_shares, "price": price,
                    "amount": sell_shares * price, "fee": fee,
                    "realized_pnl": round(realized, 4),
                    "ref_price": (float(o.get("ref_price")) if o.get("ref_price") is not None else None),
                    "fill_price": round(price, 4),
                    "ref_plan_id": o["ref_plan_id"],
                    "ref_signal_id": o["ref_signal_id"], "reason": reason,
                })
                # 卖出可能只成交一部分（持仓不够时按实际卖出股数记账），
                # 因此 amount 用**实际卖出股数 × 价格**，与上面 cash 的加减同源。
                events.append(_fill_event(order_id, code, "sell", sell_shares, price,
                                          sell_shares * price, fee, day,
                                          o["ref_plan_id"]))
                _sync_fill(order_id, o, price, day, partial=(sell_shares != shares))
                realized_total += realized
            else:
                raise SimulationError("未知订单方向：%s" % side)

        # ----（2）收盘：出信号 + 下单（决策日 = 今天） ----
        # 这两类事件只登记「今天收盘时决定了什么」，不动钱、不动持仓。
        # 真正的成交在上面（1）里，发生在**下一个**交易日开盘。
        for plan in plans_by_day.get(day, []):
            events.append({
                "event_type": "SIGNAL",
                "payload": {
                    "plan_id": plan["plan_id"],
                    "signal_run_id": plan.get("signal_run_id") or "",
                    "decision_date": plan["trade_date"],
                    "snapshot_version": plan.get("snapshot_version") or "",
                    "target_count": plan.get("target_count"),
                    "order_count": len(plan["orders"]),
                },
            })
        for o in orders_by_submit_day.get(day, []):
            code = o["code"]
            side = o["side"]
            order_id = "%s|%s|%s" % (o["ref_plan_id"], code, side)
            events.append({
                "event_type": "ORDER_SUBMIT",
                "payload": {
                    "order_id": order_id, "code": code, "side": side,
                    "shares": int(o["shares"]),
                    # 记的是**下单时**的参考价与预估额（portfolio_order 里的值）：
                    # 下单那一刻还不知道 T+1 开盘价，这正是「T+1 成交」的含义。
                    "price": float(o["ref_price"]),
                    "amount": float(o["amount"]), "fee": float(o["fee"]),
                    "ref_plan_id": o["ref_plan_id"],
                    "ref_signal_id": o["ref_signal_id"],
                    "decision_date": day,
                    "exec_date": o["exec_date"],      # 预计成交日
                    "reason": o.get("reason") or "",
                },
            })
            # ★ 状态机接线（任务卡 103 活2）：下单即登记 PENDING。
            #   走 sync_replay_status（重放幂等语义），拒绝/成交走 set_order_status
            #   的原路守卫；唯一写入口仍是 order_state。
            ostate.sync_replay_status(
                conn, order_id, ostate.STATUS_PENDING,
                plan_id=o["ref_plan_id"], code=code, side=side,
                reason="下单（决策日 %s，参考价 %.4f，预计成交日 %s）"
                       % (day, float(o["ref_price"]), o["exec_date"] or "?"))

        # 收市盯市 + 每日快照
        position_value = 0.0
        pnl_float = 0.0
        day_notes = []
        for code, pos in positions.items():
            if pos["shares"] <= 0:
                continue
            mark, how = _mark_price(closes_by_day, day, code, last_prices, pos)
            last_prices[code] = mark
            if how:
                day_notes.append("%s=%s" % (code, how))
            position_value += mark * pos["shares"]
            pnl_float += (mark - pos["cost_price"]) * pos["shares"]
        total = cash + position_value
        if total > peak:
            peak = total
        dd = (peak - total) / peak if peak > 0 else 0.0
        if dd > max_dd:
            max_dd = dd
        dailies.append({
            "trade_date": day, "cash": round(cash, 2),
            "position_value": round(position_value, 2),
            "total_value": round(total, 2),
            "pnl_float": round(pnl_float, 2),
            "realized_pnl": round(realized_total, 2),
            "drawdown": round(dd, 10),
            "note": "；".join(day_notes),
        })

    # T+1 还没到的订单：不成交，但**必须留痕** —— 否则它会静默消失，
    # 看上去像组合层压根没下过这一单。（它们仍有 ORDER_SUBMIT 事件，只是没有 FILL。）
    if pending_orders:
        for o in pending_orders:
            skipped_notes.append(
                "%s %s %s %d 股待成交：成交日 %s 超出本次重放边界 %s"
                % (o["decision_date"], o["code"], o["side"], int(o["shares"]),
                   o["exec_date"] or "（日历里没有更晚的开市日）", end_date))

    # ref_price（决策日收盘参考价）vs 成交价（T+1 开盘）：定价时点对账汇总。
    # 偏差 ≥5% 的单点名进 skipped_notes（提示而非改数，谁也不裁决谁）。
    big_devs = [d for d in ref_devs if abs(d["dev"]) >= 0.05]
    for d in big_devs:
        skipped_notes.append(
            "ref_price 偏差 %+.1f%%：%s（参考价 %.4f → 成交价 %.4f，%s）"
            % (d["dev"] * 100, d["order_id"], d["ref_price"], d["fill_price"], d["exec_date"]))
    ref_price_summary = {
        "filled": len(ref_devs),
        "max_abs_dev": round(max((abs(d["dev"]) for d in ref_devs), default=0.0), 6),
        "mean_dev": round(sum(d["dev"] for d in ref_devs) / len(ref_devs), 6) if ref_devs else 0.0,
        "over_5pct": len(big_devs),
        "note": "ref_price=决策日收盘（下单参考），成交价=T+1 开盘（可过滑点），两者时点不同",
    }

    end = dailies[-1]
    total_value = end["total_value"]
    return {
        "start_date": start_date, "end_date": end_date,
        "initial_cash": initial_cash, "plan_count": len(plans),
        "trade_count": len(trades),
        "skipped_count": skipped_buy + skipped_sell,
        "skipped_buy": skipped_buy, "skipped_sell": skipped_sell,
        # 本次重放用的滑点模型：进指纹、进库（事后能回答「这个 run 是按几 bp 跑的」）
        "slippage_model": slip_model,
        "end_cash": end["cash"], "position_value": end["position_value"],
        "total_value": total_value,
        # 总收益的落库精度：10 位小数（2026-10-23 起）。
        # 以前 6 位够用是因为费用全是整数分；卖出补记印花税后出现分以下零头，
        # 6 位舍入的截断误差（~2e-7）会超过独立复核对 total_return 的 1e-9 容差。
        # 精度不是口径：值没变，只是别把复核能看见的真差异用舍入抹平。
        "total_pnl": round(total_value - initial_cash, 2),
        "total_pnl_pct": round((total_value - initial_cash) / initial_cash, 10)
        if initial_cash else 0.0,
        "max_drawdown": round(max_dd, 10),
        "trades": trades, "positions": _positions_snapshot(positions),
        "dailies": dailies,
        "ref_price_check": ref_price_summary,
        "note": "；".join(skipped_notes),
        "events": events,
    }


# ---------------------------------------------------------------------------
# 审计事件的组装（只组装，不落库；落库只走 audit_store.append 一个口）
# ---------------------------------------------------------------------------
def _fill_event(order_id: str, code: str, side: str, shares: int, price: float,
                amount: float, fee: float, day: str, plan_id: str) -> dict:
    """一笔成交事件。

    ⚠️ amount / fee 必须是**实际发生的**值，不能现场用费率重算：
    本层的手续费口径是「佣金万2.5 + 过户万0.1 + 滑点5bp（各单边）+ 卖出印花税0.05%」
    （2026-10-24 起统一到 recSettle，往返 0.202%），
    用费率乘出来的数在有小额单/进位时对不上（详见 audit_replay.py 顶部说明）。
    """
    return {
        "event_type": "ORDER_FILL",
        "payload": {
            "order_id": order_id, "code": code, "side": side,
            "shares": int(shares), "price": float(price),
            "amount": float(amount), "fee": float(fee),
            "trade_date": day, "ref_plan_id": plan_id,
        },
    }


def _reject_event(order_id: str, code: str, side: str, shares: int, day: str,
                  reason: str, need, have) -> dict:
    """一笔被拒（跳过）的订单事件。拒单不动钱、不动持仓，只留痕。

    这两类拒单就是项目原来的「历史拒单」判定（买入现金不足 / 卖出无持仓），
    本批次一字未改，只是额外留了一条可机读的审计痕。
    """
    payload = {
        "order_id": order_id, "code": code, "side": side,
        "shares": int(shares), "trade_date": day, "reason": reason,
    }
    if need is not None:
        payload["need"] = round(float(need), 2)
    if have is not None:
        payload["have"] = round(float(have), 2)
    return {"event_type": "ORDER_REJECT", "payload": payload}


def _mark_price(closes_by_day, day, code, last_prices, pos) -> Tuple[float, str]:
    """定价：当日收盘 → 沿用前价 → 用成本价兜底（note 说明）。"""
    day_closes = closes_by_day.get(day)
    if day_closes and code in day_closes:
        return day_closes[code][1], ""
    if code in last_prices:
        return last_prices[code], "沿用前价"
    return pos["cost_price"], "无行情按参考价估"


def _name_of(closes_by_day, day, code) -> str:
    day_closes = closes_by_day.get(day) or {}
    hit = day_closes.get(code)
    return hit[0] if hit else ""


def _positions_snapshot(positions: Dict[str, dict]) -> List[dict]:
    out = []
    for code, pos in positions.items():
        if pos["shares"] <= 0:
            continue
        out.append({
            "code": code, "name": pos["name"], "shares": pos["shares"],
            "cost_price": round(pos["cost_price"], 4),
            "cost_value": round(pos["cost_price"] * pos["shares"], 2),
            "open_date": pos["open_date"], "status": "open",
        })
    return out


def _fingerprint(sim: dict) -> str:
    """内容指纹：同输入必得同指纹（幂等的判据）。"""
    payload = {
        "version": SIMULATION_VERSION,
        "start": sim["start_date"], "end": sim["end_date"],
        "cash": round(sim["initial_cash"], 2),
        "trades": [(t["trade_date"], t["code"], t["side"], t["shares"],
                    round(t["price"], 4)) for t in sim["trades"]],
        "skipped_buy": sim["skipped_buy"], "skipped_sell": sim["skipped_sell"],
    }
    # 滑点模型：只有非零才进指纹。零滑点与「改造前没有滑点这回事」等价，
    # 指纹也必须等价 —— 否则历史 run 全部失配，零滑点基准就没法直接拿历史来对。
    sl = sim.get("slippage_model")
    if sl is not None and not slip_mod.is_zero(sl):
        payload["slippage"] = json.loads(slip_mod.to_json(slip_mod.validate(sl)))
    text = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    return "md5:" + hashlib.md5(text.encode("utf-8")).hexdigest()


def _persist(conn, sim: dict) -> SimResult:
    """落库（幂等：同指纹复用已有 run）。"""
    fp = _fingerprint(sim)
    run_id = "sim-%s-%s-%s" % (sim["start_date"], sim["end_date"], fp[4:16])

    # ---- 九项指标（第五批）----
    # 输入两条序列：总资产曲线、持仓市值曲线。**第 0 位是起点**（初始资金、空仓），
    # 其后逐日取 simulation_daily —— 与 metrics 模块的输入约定（首根 R=NaN、w_0=0）
    # 天然对齐，不需要额外补位。
    totals = [sim["initial_cash"]] + [d["total_value"] for d in sim["dailies"]]
    poss = [0.0] + [d["position_value"] for d in sim["dailies"]]
    rets_seq, wts_seq = mt.series_from_nav(totals, poss)
    mres = mt.compute_all(rets_seq, wts_seq)

    meta = {
        "run_id": run_id, "start_date": sim["start_date"],
        "end_date": sim["end_date"],
        "created_at": dt.datetime.now(_CAPTURED_TZ).isoformat(timespec="seconds"),
        "simulation_version": SIMULATION_VERSION,
        "initial_cash": round(sim["initial_cash"], 2),
        "plan_count": sim["plan_count"], "trade_count": sim["trade_count"],
        "skipped_count": sim["skipped_count"],
        "skipped_buy": sim["skipped_buy"], "skipped_sell": sim["skipped_sell"],
        "end_cash": sim["end_cash"], "position_value": sim["position_value"],
        "total_value": sim["total_value"], "total_pnl": sim["total_pnl"],
        "total_pnl_pct": sim["total_pnl_pct"],
        "max_drawdown": sim["max_drawdown"],
        # 算不出就落 NULL（不硬凑数）。口径与回测层逐字相同。
        "sharpe": mt.nan_to_none(mres["sharpe"]),
        "turnover_total": mt.nan_to_none(mres["turnover_total"]),
        "turnover_annual": mt.nan_to_none(mres["turnover_annual"]),
        # 批2 补的三项（total_pnl_pct 已是「总收益」，不重复存）。
        "annual_return": mt.nan_to_none(mres["annual_return"]),
        "win_rate_daily": mt.nan_to_none(mres["win_rate_daily"]),
        "n_days": int(mres["n_days"]),
        "fingerprint": fp, "note": sim["note"] or None,
    }
    slm = sim.get("slippage_model") or {}
    if slm and not slip_mod.is_zero(slm):
        meta["slippage_bps"] = float(slm["bps"])
        meta["slippage_model_json"] = slip_mod.to_json(slm)
    # 零滑点：两列留空（不是 0）—— 「当时是零滑点」和「当时还没有滑点这回事」
    # 在库里要能分清，故零滑点不写值。
    run_id, reused = store.save_run(conn, meta)
    # 子表与汇总必须同生共死：同指纹重跑时先清后写（replace=reused），
    # 否则旧的多余日期 / 旧成交会留在库里，和刚刷新的汇总再次对不上。
    store.save_children(conn, run_id, sim["trades"], sim["positions"],
                        sim["dailies"], replace=reused)
    return SimResult(
        run_id=run_id, start_date=sim["start_date"], end_date=sim["end_date"],
        initial_cash=meta["initial_cash"], plan_count=sim["plan_count"],
        trade_count=sim["trade_count"], skipped_count=sim["skipped_count"],
        skipped_buy=sim["skipped_buy"], skipped_sell=sim["skipped_sell"],
        end_cash=sim["end_cash"], position_value=sim["position_value"],
        total_value=sim["total_value"], total_pnl=sim["total_pnl"],
        total_pnl_pct=sim["total_pnl_pct"], max_drawdown=sim["max_drawdown"],
        sharpe=mres["sharpe"], turnover_total=mres["turnover_total"],
        turnover_annual=mres["turnover_annual"], n_days=int(mres["n_days"]),
        annual_return=mres["annual_return"], win_rate_daily=mres["win_rate_daily"],
        fingerprint=fp, reused=reused, note=sim["note"] or "",
        trades=sim["trades"], positions=sim["positions"], dailies=sim["dailies"],
        ref_price_check=sim.get("ref_price_check") or {},
    )
