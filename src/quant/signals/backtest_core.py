# -*- coding: utf-8 -*-
"""信号层 · 历史回测（版本号见 BACKTEST_VERSION）。

╔══════════════════════════════════════════════════════════════════════════════╗
║ ⚠️ DEPRECATED（任务卡 102 活1，2026-10-20）：**短样本回测已退役**。            ║
║                                                                              ║
║  本模块的 `run_backtest()` 不再是对外回测入口 —— canonical 唯一入口是          ║
║      src/quant/signals/canonical_backtest.py                                 ║
║  它借研究线 `quant_trader/backtest/engine.py`（design/holdout 纪律、          ║
║  walk-forward、宽市场研究都在那边），输出端强制过「滑点 + 独立指标复算」两道。  ║
║                                                                              ║
║  为什么退役：两套引擎并存 → 同一个策略两个数；而且本模块的组合曲线口径有硬伤     ║
║  （日收益按 T+1 开盘→当日收盘计、每天平仓，**系统性漏掉隔夜跳空**，            ║
║   且曲线不扣手续费）。证据见 docs/交付_回测归一_20261020.md 的对账表。          ║
║                                                                              ║
║  ⚠ 2026-10-23 外部审计更正：上面「漏掉隔夜跳空」的定性**说反了方向**——        ║
║  本模块「T+1 开盘进 → 当日收盘出」不含的恰恰是**决策之后**的隔夜跳空，          ║
║  那段本来就不该算（现实里 close 出信号后只能 T+1 开盘成交）= 现实可执行口径；    ║
║  反倒是 canonical 引擎的 close→close 把「信号还没算出来那段跳空」白送给了策略。  ║
║  退役两套引擎并存的裁决不变；本模块组合曲线「不扣手续费」的硬伤定性不变；         ║
║  但「漏跳空」不再作为退役理由引用。详见 canonical_backtest.compare_engines。    ║
║                                                                              ║
║  保留什么：文件**不删**（红线），以下函数仍被复用且与引擎无关 ——              ║
║      fetch_history_bars / trading_days_between / backtest_over_bars /        ║
║      summarize_picks / build_portfolio_daily / _history_as_of / _build_qset   ║
║  它们只做「取数 / 切窗 / 逐笔统计」，是数据层与统计口径，不是引擎。            ║
║  调用 `run_backtest()` 会发 DeprecationWarning（不静默、也不硬拦，           ║
║  免得历史脚本与自检当场炸掉）。                                               ║
╚══════════════════════════════════════════════════════════════════════════════╝

一句话说明它干什么：
    选定一段历史区间 → 用与「当日信号」完全同一套因子/可成交判定（复用
    signal_pipeline.build_rows）逐日选出候选 → 按持有 N 个交易日后结算收益
    → 统计胜率/平均收益/最好最差 → 落库（幂等）。

四条纪律，都落在代码里而不是注释里：
  · as-of：每个信号日只用「当日及之前」的 K 线（slice_as_of 内硬断言，
    外加 _build_qset 里的 ensure_bars_as_of 哨兵），
    回测绝不偷看未来；持有期收益也只数「信号日之后」的 K 线。
  · 只读上游：本模块只写 signal_backtest_* 三张表，绝不回写 signal_run /
    signal_row / signal_factor_value（那三张是「当日信号」的现场）。
  · 幂等：run_id 与指纹由输入（区间/池/参数）推导，同输入重跑得到同一行。
  · 组合曲线（第五批）：逐笔 picks 之外，另按「等权组合」口径聚合出一条每日
    净值曲线落进 signal_backtest_daily —— 年化 / 夏普 / 换手要的是**组合曲线**，
    「逐笔独立」口径根本算不出来。**逐笔口径一格未动**（胜率 / 平均 / 中位 /
    最好最差全部照旧），新增口径是**叠加**，不是改写。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import logging
import math
import os
import sqlite3
import warnings
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import signal_env
import factor_lib as fl
import quote_source as qs
import signal_pipeline as sp
import universe as uni
import tradability as td

signal_env.ensure_paths()
import trade_calendar as tcal            # noqa: E402  （数据层模块，平铺导入）
import adjust_store as astore            # noqa: E402  （复权因子；因子窗口用，成交价不用）
# 时序哨兵（第三批）：as-of 契约的公共守卫，异常类与 factor_lib 是同一个。
# 契约原文见 docs/时序契约_as-of与T加1.md。
from quant.core.timing_guard import ensure_bars_as_of as _ensure_bars_as_of  # noqa: E402
# 统一指标模块（第五批）：九项指标的唯一定义处。本模块只调用它，不自己算一遍
# —— 同一个词在两处各算各的，早晚对不上。
from quant import metrics as mt          # noqa: E402
# 独立指标复核守卫（第五批·批2）：把 scripts/verify_metrics.py（另一份实现）
# 挂在每次回测收尾，超容差就把该 run 标记异常。
from quant.core.metrics_check import verify_run as _verify_metrics_run  # noqa: E402

# 参数管控（第六批）：回测前也要过参数守卫 —— 回测跑的是哪套参数，必须和登记过的一致。
from quant.core import param_guard as pguard      # noqa: E402
from quant.core import slippage as slip_mod       # noqa: E402

BACKTEST_VERSION = "backtest-0.4.0"     # 0.4.0：因子窗口接入 adj_factor 复权（成交价/收益仍不复权）

# ---- 退役标记（任务卡 102 活1）------------------------------------------------
# 唯一 canonical 回测入口。自检 C10 会扫全仓：除了本文件与自检，谁都不许再
# 直接调 `backtest_core.run_backtest`，调了就是「两套引擎两个数」。
DEPRECATED = True
DEPRECATED_SINCE = "2026-10-20"
REPLACED_BY = "quant.signals.canonical_backtest"

logger = logging.getLogger(__name__)
# ⚠️ 本次（第五批·加指标）**刻意不升版本号**：它进了 fingerprint，一升就会让
#    历史 run 永远无法命中，与「同参数重跑 → 命中旧 run → 幂等补空补齐新列」
#    的做法直接冲突。本次不改任何既有业务数字（胜率/平均/中位/最好最差一字不变），
#    只追加四列指标，所以版本号保持不动。
CAPTURED_TZ = dt.timezone(dt.timedelta(hours=8))

DEFAULT_HOLD_DAYS = 10        # 默认持有 10 个交易日结算一次（约两周）
DEFAULT_TOP_N = 5             # 每个信号日默认取前 5 名
FETCH_BUFFER_DAYS = 150       # 取数起始日再往前推的自然日缓冲（覆盖因子最长窗口 21 根）
# 一次完整交易（买入 + 卖出）合计的费率：佣金 + 印花税。
# 0.0016 = 双边 0.16%（佣金约万3×2 + 卖出印花税约万5 + 滑点粗估）。
# 口径：net_return = gross_return - round_trip_fee×100（单位：百分点）。
DEFAULT_ROUND_TRIP_FEE = 0.0016
MAX_EXEC_DELAY = 5             # 涨停/跌停/停牌导致无法成交时，最多顺延几个交易日

RUN_COLUMNS = (
    "run_id", "start_date", "end_date", "created_at", "backtest_version",
    "signal_version", "pool_source", "pool_size", "top_n", "hold_days",
    "source_order", "sample_count", "win_count", "win_rate", "avg_return",
    "median_return", "best_return", "best_code", "best_date", "worst_return",
    "worst_code", "worst_date", "pending_count", "fingerprint",
    "config_fingerprint", "note",
    "win_count_net", "win_rate_net", "avg_return_net", "median_return_net",
    "round_trip_fee", "use_regime",
    # 统一指标模块（第五批）· 等权组合口径（可空：算不出时落 NULL）
    #   批1 落 annual_return / sharpe / turnover_total / turnover_annual；
    #   批2 为「九项逐项可对账」再补 total_return / max_drawdown /
    #   win_rate_daily / n_days —— 独立复核（scripts/verify_metrics.py）要有
    #   落库值才能比对，缺的那几项本来就没有对照物。
    "annual_return", "sharpe", "turnover_total", "turnover_annual",
    "total_return", "max_drawdown", "win_rate_daily", "n_days",
    # 第六批·滑点：这一期按几 bp 跑的。零滑点留空（不是 0）——
    # 「当时是零滑点」和「当时还没有滑点这回事」要能分清。
    "slippage_bps", "slippage_model_json",
)

PICK_COLUMNS = ("run_id", "trade_date", "code", "name", "close", "buy_price",
                "entry_date", "hold_close", "hold_date", "return_pct",
                "return_pct_net", "hit", "note")

# 组合净值曲线（第五批）：signal_backtest_daily 的列顺序
DAILY_COLUMNS = ("run_id", "trade_date", "equity", "position_value",
                 "weight", "daily_return", "holding_count", "note")

# 第五批新加的指标列 —— _save 走「幂等补空」时只认这几列，
# 别的列一个字都不许覆盖（历史 run 的业务数字必须原封不动）。
# ⚠️ 这里的「胜率」是**组合日收益口径**的胜率，与逐笔口径的 `win_rate` 列
#    不是同一个东西，所以单起一个名字 win_rate_daily，绝不覆盖 win_rate。
NEW_METRIC_COLUMNS = ("annual_return", "sharpe", "turnover_total",
                      "turnover_annual", "total_return", "max_drawdown",
                      "win_rate_daily", "n_days")

# 非空新列的兜底默认值：调用方（含自检）构造的 meta 可能没有这些键，
# 直接用 meta.get() 会传 None，撞上 NOT NULL 约束。
_RUN_NULL_DEFAULTS = {
    "win_count_net": 0, "win_rate_net": 0.0, "avg_return_net": 0.0,
    "median_return_net": 0.0, "round_trip_fee": 0.0, "use_regime": 1,
}


def _run_value(meta: Dict, col: str):
    """从 meta 取值；缺失的新列回落到默认值，避免 NOT NULL 冲突。"""
    value = meta.get(col)
    if value is None and col in _RUN_NULL_DEFAULTS:
        return _RUN_NULL_DEFAULTS[col]
    return value


class BacktestError(Exception):
    """回测层通用异常。"""


@dataclass
class BacktestResult:
    run_id: str
    start_date: str
    end_date: str
    reused: bool
    sample_count: int
    win_count: int
    win_rate: float
    avg_return: float
    median_return: float
    best_return: Optional[float]
    best_code: Optional[str]
    best_date: Optional[str]
    worst_return: Optional[float]
    worst_code: Optional[str]
    worst_date: Optional[str]
    pending_count: int
    fingerprint: str
    config_fingerprint: str
    pool_source: str
    source_order: str
    hold_days: int = 10
    top_n: int = 5
    win_rate_net: float = 0.0
    win_count_net: int = 0
    avg_return_net: float = 0.0
    median_return_net: float = 0.0
    round_trip_fee: float = 0.0
    use_regime: bool = True
    # 统一指标模块（第五批）· 等权组合口径。NaN = 数学上无定义（落库为 NULL）。
    annual_return: float = float("nan")
    sharpe: float = float("nan")
    turnover_total: float = 0.0
    turnover_annual: float = float("nan")
    n_days: int = 0
    # 批2 补的四项（为了让九项逐项有落库对照物，独立复核才有得比）。
    total_return: float = float("nan")
    max_drawdown: float = float("nan")
    win_rate_daily: float = float("nan")
    # 独立指标复核（第五批·批2）结论 —— 上面九项的「复核守卫」。
    metrics_check: Dict = field(default_factory=dict)
    picks: List[Dict] = field(default_factory=list)
    dailies: List[Dict] = field(default_factory=list)
    note: str = ""

    def brief(self) -> str:
        return ("回测 %s ~ %s：样本 %d，胜率 %.1f%%，平均收益 %.2f%%，"
                "最好 %.2f%% / 最差 %.2f%%，未结算 %d"
                % (self.start_date, self.end_date, self.sample_count,
                   self.win_rate * 100.0, self.avg_return,
                   self.best_return or 0.0, self.worst_return or 0.0,
                   self.pending_count))


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def _now_iso() -> str:
    return dt.datetime.now(CAPTURED_TZ).replace(microsecond=0).isoformat()


def _nan_to_none(v):
    """NaN / ±inf → None（落库存 NULL）。实现统一放在 metrics 模块里。"""
    return mt.nan_to_none(v)


def fingerprint_of(start_date: str, end_date: str, codes: Sequence[str],
                   top_n: int, hold_days: int, params_map: Dict[str, Dict],
                   weighted_names: Sequence[str], source_order: Sequence[str],
                   regime: bool = True, round_trip_fee: float = 0.0,
                   slippage=None, adj: Optional[Dict] = None) -> str:
    """回测指纹：只由输入决定，跟运行时刻无关。

    regime：是否启用市场状态自适应因子方向（False = 全部用因子登记默认方向）。
    为区分同参不同方向逻辑的 run，把它编进指纹。
    round_trip_fee：双边费率，为区分同参不同费率的 run，也编进指纹。
    slippage：滑点模型。**只有非零才编进指纹** —— 零滑点与「改造前没有滑点这回事」
    在结果上完全等价，指纹也必须等价，否则所有历史 run 都会失配，
    「零滑点基准」就没法直接拿历史 run 来对比了。
    """
    payload = {
        "start": start_date, "end": end_date,
        "codes": sorted(str(c) for c in codes),
        "top_n": int(top_n), "hold_days": int(hold_days),
        "params": {k: {kk: round(float(vv), 6) for kk, vv in sorted(v.items())}
                   for k, v in sorted(params_map.items())},
        "factors": list(weighted_names),
        "source_order": [str(s).split(":")[0] for s in source_order],
        "regime": bool(regime),
        "round_trip_fee": round(float(round_trip_fee), 8),
        "version": BACKTEST_VERSION,
        "signal_version": signal_env.SIGNAL_VERSION,
    }
    if adj is not None:
        payload["adj"] = adj
    if slippage is not None and not slip_mod.is_zero(slippage):
        payload["slippage"] = json.loads(slip_mod.to_json(slip_mod.validate(slippage)))
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return "md5:" + hashlib.md5(raw).hexdigest()


# ---------------------------------------------------------------------------
# 历史行情：一次取全区间，之后逐信号日切片（as-of 由 slice_as_of 保证）
# ---------------------------------------------------------------------------
def fetch_history_bars(codes: Sequence[str], start_date: str, end_date: str,
                       name_of, source_order: Sequence[str]) -> Tuple[
                           Dict[str, List[fl.Bar]], Dict[str, str], List[str]]:
    """按行情源优先级取每只标的 [start_date 缓冲, end_date] 的日线。

    返回 (bars, sources_by_code, failures)。某只全源失败时该代码不进 bars。
    """
    fetch_start = (dt.date.fromisoformat(str(start_date))
                   - dt.timedelta(days=FETCH_BUFFER_DAYS)).isoformat()
    order = [s for s in (list(source_order) if source_order else list(qs.DEFAULT_SOURCE_ORDER))
             if s in qs._REAL_FETCHERS] or list(qs.DEFAULT_SOURCE_ORDER)
    # ★ 复权口径闸门（adjust-0.1.0，甲方第一步第 2 项）：
    #   降级链里混着不同复权口径的源（sina 不复权 / tencent 前复权 / em 不复权）
    #   ⇒ 同一次回测里不同票可能落在不同口径上。
    #   本仓统一 = 不复权（成交价必须是真实价格），口径不符的源直接跳过。
    order = qs._filter_by_adjust_mode(order)
    if not order:
        raise ValueError("没有符合复权口径的行情源（统一口径=不复权）")

    bars: Dict[str, List[fl.Bar]] = {}
    sources_by_code: Dict[str, str] = {}
    failures: List[str] = []
    for code in codes:
        name = name_of(code)
        errors: List[str] = []
        for src in order:
            try:
                got = qs._REAL_FETCHERS[src](code, fetch_start, end_date, name)
            except Exception as exc:              # 单只 / 单源失败不拖垮整体
                errors.append("%s:%s" % (src.split(":")[0], type(exc).__name__))
                continue
            if got:
                got = [b for b in got if b.date <= end_date]   # 只砍未来，保留 start 前的缓冲 K 线供因子取窗
                if got:
                    bars[code] = got
                    sources_by_code[code] = src
                    break
                errors.append("%s:empty-in-range" % src.split(":")[0])
                continue
            errors.append("%s:empty" % src.split(":")[0])
        else:
            failures.append("%s(%s)" % (code, "、".join(errors)))
    return bars, sources_by_code, failures


def trading_days_between(conn: sqlite3.Connection, start_date: str,
                         end_date: str) -> List[str]:
    """区间内的开市日列表（升序，只认交易日历表）。"""
    rows = conn.execute(
        "SELECT cal_date FROM trade_calendar WHERE exchange = ? AND is_open = 1 "
        "AND cal_date BETWEEN ? AND ? ORDER BY cal_date",
        (tcal.DEFAULT_EXCHANGE, str(start_date), str(end_date))).fetchall()
    return [str(r[0]) for r in rows]


def _history_as_of(day: str, bars: Dict[str, List[fl.Bar]]) -> Dict[str, List[fl.Bar]]:
    """把「全区间历史 K 线」裁成「信号日 T 允许引用的切片」。

    回测取数的姿势是「一次取全区间，之后逐信号日切」，所以传进来的 bars
    天然含晚于 T 的 K 线（持有期结算要用它们）。这一步负责把未来 K 线裁掉。
    裁完必须再过一次哨兵（在 _build_qset 里）——裁的时候手滑（例如把 `<=`
    写成 `<`、或漏掉过滤），哨兵当场响，不会让未来数据悄悄溜进决策。

    ⚠️ 自检 T9 会把这个函数临时替换成「原样返回」来验证哨兵独立生效，
       所以它必须保持「纯函数、只看入参」——不要在它里面写缓存之类的东西。
    """
    t = str(day)
    return {c: [b for b in bs if b.date <= t] for c, bs in bars.items()}


def _build_qset(day: str, bars_by_code: Dict[str, List[fl.Bar]],
                source_label: str, is_realtime: bool, origin: str) -> qs.QuoteSet:
    """把「截至某信号日的切片」组装成 QuoteSet，喂给 build_rows。

    两道 as-of 关卡都在这里：
      ① fl.slice_as_of()：切到当天，越界直接抛 FutureDataError（信号层原有防线）；
      ② timing_guard.ensure_bars_as_of()：对**切好的窗口**再断言一次最大日期 ≤ day
         （第三批新增的哨兵）。①是主刀、②是保险；两道互为冗余，故意如此——
         万一有人把①改坏（或把上游的 _history_as_of 改坏），②仍然拦得住。
    """
    bars: Dict[str, List[fl.Bar]] = {}
    codes: List[str] = []
    for code in bars_by_code:
        window = fl.slice_as_of(bars_by_code[code], day)
        if not window:
            continue
        bars[code] = window
        codes.append(code)
    # ★ as-of 哨兵（第三批）：决策真正引用的就是上面这份 bars。
    _ensure_bars_as_of(day, bars, where="回测决策窗口（backtest_core._build_qset）")
    return qs.QuoteSet(day, bars, codes, source_label, is_realtime, origin,
                       _now_iso(), note="")


# ---------------------------------------------------------------------------
# 成交可行性（2026-10-27）：T+1 开盘能不能买、到期能不能卖
# ---------------------------------------------------------------------------
def _prev_close_of(bars_code: Sequence[fl.Bar], date: str) -> Optional[float]:
    """date 之前最近一根 K 线的收盘价（算涨跌停用）。"""
    prev = None
    for b in bars_code:
        if b.date >= date:
            break
        prev = b.close
    return float(prev) if prev is not None else None


def _find_entry(bars_code: Sequence[fl.Bar], day: str, code: str, name: str):
    """从 T+1 起找第一个「开盘可买」的 K 线。

    返回 (在 future 里的索引, bar, 最后一次拒因)。T+1 开盘涨停/停牌时不
    假装买到了：顺延到下一根可买 K 线，最多 MAX_EXEC_DELAY 个交易日。
    与纸上模拟层的 tradability.assess_open 同一份规则。
    """
    future = [b for b in bars_code if b.date > day]
    last_why = ""
    for idx, b in enumerate(future[: MAX_EXEC_DELAY + 1]):
        ok, _code, why = td.assess_open(
            b, _prev_close_of(bars_code, b.date), code, name, "buy")
        if ok:
            return idx, b, last_why
        last_why = why
    return None, None, last_why or "无行情"


def _find_settle(future: Sequence[fl.Bar], entry_idx: int, hold_days: int,
                 bars_code: Sequence[fl.Bar], code: str, name: str):
    """从「进场后第 hold_days 根」起找第一个「收盘可卖」的 K 线。

    返回 (索引, bar, 最后一次拒因)。到期日收盘跌停/停牌时顺延，不按一个
    卖不出的价格结算。注意卖出用 assess_close(side="sell")：收盘涨停仍可卖，
    不能拿通用的 assess()（涨停也判不可成交）把能卖的票误杀。
    """
    start = int(entry_idx) + int(hold_days) - 1
    if start >= len(future):
        return None, None, "历史不足"
    last_why = ""
    for idx in range(start, min(len(future), start + MAX_EXEC_DELAY + 1)):
        b = future[idx]
        ok, _code, why = td.assess_close(
            b, _prev_close_of(bars_code, b.date), code, name, "sell")
        if ok:
            return idx, b, last_why
        last_why = why
    return None, None, last_why or "无行情"


# ---------------------------------------------------------------------------
# 总入口
# ---------------------------------------------------------------------------
def backtest_over_bars(days: Sequence[str], bars: Dict[str, List[fl.Bar]],
                       specs: Sequence[fl.FactorSpec], params_map: Dict[str, Dict],
                       top_n: int, hold_days: int, source_label: str,
                       index_bars: Optional[Sequence[fl.Bar]] = None,
                       round_trip_fee: float = 0.0,
                       slippage_model=None,
                       enable_flip: Optional[bool] = None,
                       adj_map: Optional[Dict[str, Dict[str, float]]] = None
                       ) -> List[Dict]:
    """核心：给定交易日序列与全区间历史 K 线，逐信号日产出候选及持有期结果。

    ★ 进场口径：**T 日收盘出信号 → T+1 开盘价进场**（2026-10-16 起，与纸上模拟盘
      同口径）。即 buy_price = 信号日之后第一根 K 线的 open，不再是信号日收盘价 ——
      用信号日收盘价进场等于「信号还没出来就已经买到了」，那个数字是虚的。
      持有期终点仍是信号日后第 hold_days 根 K 线的**收盘价**（卖出价口径未改）。

    与 run_backtest 拆开，是为了自检能离线用合成 K 线直接测这套逻辑（不联网）。
    as-of 纪律由 slice_as_of 的硬断言保证；持有期只数信号日之后的 K 线。

    index_bars：大盘指数（sh000001）历史 K 线，用于市场状态自适应因子方向
    （上行市动量/均线正指、下行市反指）；为 None 时全部用因子登记默认方向。
    方向表统一由 fl.direction_map() 产出——与实盘信号层同一函数，不许各算各的。
    enable_flip：方向翻转开关，透传给 fl.direction_map（2026-10-23 起默认停用，
    见 factor_lib.REGIME_FLIP_DEFAULT 的降级说明；use_regime=True 的老口径
    由调用方显式传 True 保持语义）。

    round_trip_fee：一次完整交易（买入 + 卖出）合计费率，0.0016 = 双边 0.16%。
    毛收益 return_pct 不动；净收益 return_pct_net = 毛收益 - 费率×100（百分点）。
    """
    picks: List[Dict] = []
    for day in days:
        # 按信号日切历史：每只标的只保留「当日及之前」的 K 线，天然无未来数据。
        # （这里用显式过滤而不是 slice_as_of，是因为 bars 是「全区间」的，
        #  对未到信号日的代码必然包含未来 K 线；过滤后再进 _build_qset 就不会触发
        #  FutureDataError。切完的窗口进 _build_qset 时还有一道独立哨兵兜底，
        #  未来函数防线的硬测试见自检 T9。）
        hist = _history_as_of(day, bars)
        # 窗口不足的标的由因子自行返回 None（不会成为候选），不整体跳过信号日
        qset = _build_qset(day, hist, source_label, True, source_label)
        if not qset.codes:
            continue
        # 市场状态自适应方向：大盘指数当日 20 日动量 > 0 用上行方向，否则下行方向。
        # 唯一口径 fl.direction_map（实盘信号层调同一函数），禁止此处另写一份。
        # 2026-10-23 审计：翻转默认停用（REGIME_FLIP_DEFAULT=False），本函数把
        # enable_flip 原样透传——use_regime=True 的调用方传 True 保持老口径语义。
        dir_map = fl.direction_map(specs, index_bars, day, enable_flip=enable_flip)
        rows, _ = sp.build_rows(day, qset, specs, params_map, top_n,
                                dir_map=dir_map, adj_map=adj_map)
        for r in rows:
            if r["signal_type"] != sp.SIGNAL_LONG:
                continue
            close = r["close"]
            if not close or close <= 0:
                continue
            future = [b for b in bars[r["code"]] if b.date > day]
            fee_pct = round(float(round_trip_fee) * 100.0, 4)
            entry_idx, entry, entry_why = _find_entry(
                bars[r["code"]], day, r["code"], r["name"])
            if entry is None:
                picks.append({
                    "trade_date": day, "code": r["code"], "name": r["name"],
                    "close": close, "buy_price": None, "hold_close": None,
                    "hold_date": None, "entry_date": None,
                    "return_pct": None, "return_pct_net": None, "hit": 0, "hit_net": 0,
                    "note": ("T+1 起 %d 个交易日内无法买入：%s"
                             % (MAX_EXEC_DELAY + 1, entry_why)),
                })
                continue
            if len(future) < entry_idx + hold_days:
                picks.append({
                    "trade_date": day, "code": r["code"], "name": r["name"],
                    "close": close, "buy_price": None, "hold_close": None,
                    "hold_date": None, "entry_date": entry.date,
                    "return_pct": None, "return_pct_net": None, "hit": 0, "hit_net": 0,
                    "note": ("历史不足：%s 之后只有 %d 个交易日（进场顺延 %d 根），"
                             "无法持有 %d 日" % (day, len(future), entry_idx, hold_days)),
                })
                continue
            # ★ 进场价 = **实际可买日**的开盘价（T+1 或顺延后），加买入滑点。
            #   与纸上模拟盘同一口径；旧口径用信号日收盘价，等于信号没出来就买到了。
            buy_price = slip_mod.apply_price(float(entry.open), "buy", slippage_model) \
                if slippage_model is not None else float(entry.open)
            if buy_price <= 0:
                picks.append({
                    "trade_date": day, "code": r["code"], "name": r["name"],
                    "close": close, "buy_price": None, "hold_close": None,
                    "hold_date": None, "entry_date": entry.date,
                    "return_pct": None, "return_pct_net": None, "hit": 0, "hit_net": 0,
                    "note": "进场日（%s）开盘价无效（%.4f），无法结算" % (entry.date, buy_price),
                })
                continue
            settle_idx, settle, settle_why = _find_settle(
                future, entry_idx, hold_days, bars[r["code"]], r["code"], r["name"])
            if settle is None:
                picks.append({
                    "trade_date": day, "code": r["code"], "name": r["name"],
                    "close": close, "buy_price": round(buy_price, 4),
                    "hold_close": None, "hold_date": None,
                    "entry_date": entry.date,
                    "return_pct": None, "return_pct_net": None, "hit": 0, "hit_net": 0,
                    "note": ("到期后 %d 个交易日内无法卖出：%s"
                             % (MAX_EXEC_DELAY + 1, settle_why)),
                })
                continue
            # ★ 卖出价 = 实际可卖日的收盘价，加卖出滑点。
            #   旧实现只给买入价加滑点、卖出按原始收盘结算，等于卖侧零成本。
            sell_price = slip_mod.apply_price(float(settle.close), "sell", slippage_model) \
                if slippage_model is not None else float(settle.close)
            ret = (sell_price / buy_price - 1.0) * 100.0
            ret_net = ret - fee_pct
            notes = []
            if entry_idx > 0:
                notes.append("T+1 不可买（%s），顺延 %d 个交易日到 %s 开盘"
                             % (entry_why or "?", entry_idx, entry.date))
            delay = settle_idx - (entry_idx + int(hold_days) - 1)
            if delay > 0:
                notes.append("到期日不可卖（%s），顺延 %d 个交易日到 %s 收盘"
                             % (settle_why or "?", delay, settle.date))
            picks.append({
                "trade_date": day, "code": r["code"], "name": r["name"],
                "close": close, "buy_price": round(buy_price, 4),
                "entry_date": entry.date,
                "hold_close": round(sell_price, 4),
                "hold_date": settle.date, "return_pct": round(ret, 4),
                "return_pct_net": round(ret_net, 4),
                "hit": 1 if ret > 0 else 0, "hit_net": 1 if ret_net > 0 else 0,
                "note": "；".join(notes) if notes else None,
            })
    return picks


def summarize_picks(picks: Sequence[Dict]) -> Dict:
    """汇总统计（run_backtest 与自检共用同一份公式，避免两处口径漂移）。

    返回毛口径与净口径各一套：
      · 毛：win_count / win_rate / avg_return / median_return（纯价格涨幅）
      · 净：win_count_net / win_rate_net / avg_return_net / median_return_net
            （毛收益再扣一次完整交易的双边费率）
    另含 best/worst 及各自 code/date、pending_count。
    """
    settled = [p for p in picks if p.get("return_pct") is not None]
    n = len(settled)
    win = sum(1 for p in settled if p.get("hit"))
    rets = [p["return_pct"] for p in settled]
    avg = round(sum(rets) / n, 4) if n else 0.0
    median = round(sorted(rets)[n // 2], 4) if n else 0.0
    best = max(settled, key=lambda p: p["return_pct"]) if n else None
    worst = min(settled, key=lambda p: p["return_pct"]) if n else None

    # 净口径：老记录没有 return_pct_net 时回退毛收益（等价于零费率）
    def _net(p):
        v = p.get("return_pct_net")
        return p["return_pct"] if v is None else v

    rets_net = [_net(p) for p in settled]
    win_net = sum(1 for p in settled if p.get("hit_net", p.get("hit")))
    avg_net = round(sum(rets_net) / n, 4) if n else 0.0
    median_net = round(sorted(rets_net)[n // 2], 4) if n else 0.0

    return {
        "sample_count": n, "win_count": win,
        "win_rate": round(win / n, 6) if n else 0.0,
        "avg_return": avg, "median_return": median,
        "win_count_net": win_net,
        "win_rate_net": round(win_net / n, 6) if n else 0.0,
        "avg_return_net": avg_net, "median_return_net": median_net,
        "best_return": best["return_pct"] if best else None,
        "best_code": best["code"] if best else None,
        "best_date": best["trade_date"] if best else None,
        "worst_return": worst["return_pct"] if worst else None,
        "worst_code": worst["code"] if worst else None,
        "worst_date": worst["trade_date"] if worst else None,
        "pending_count": len(picks) - n,
    }


# ---------------------------------------------------------------------------
# 等权组合净值曲线（第五批）：把逐笔 picks 聚合成一条能算指标的曲线
# ---------------------------------------------------------------------------
def build_portfolio_daily(days: Sequence[str], bars: Dict[str, List[fl.Bar]],
                          picks: Sequence[Dict], top_n: int, hold_days: int,
                          round_trip_fee: float = 0.0
                          ) -> List[Dict]:
    """把逐笔 picks 聚合成「等权组合」的每日净值曲线。

    ★ 为什么需要它：逐笔 picks 是「每笔各持 hold_days 天、彼此无关」的口径，
      算不出夏普 / 年化 / 换手 —— 那些指标要的是**一条组合净值曲线**。
      本函数就是那座桥，**不改动逐笔口径的任何数字**，只额外产出一条曲线。

    口径（2026-10-16 Q9-a + Q16，2026-10-27 修订）：
      · 每个信号日 T 入选的票，自**实际进场日**（pick.entry_date，通常 T+1；
        涨停顺延时更晚）起持有到**实际卖出日**（pick.hold_date）；
      · 名义仓位 w_t = min(1, 当日在仓票数 k_t / (top_n × hold_days))；
      · 当日组合收益 R_t = w_t × 当日在仓票的等权日收益均值
                          = Σ_i r_i,t / (top_n × hold_days)（k_t 恰好约掉）；
      · 建仓当天按 buy_price → close 计，其后 close → close；
      · **建仓日扣一半双边费、卖出日扣另一半**（2026-10-27 新增）。旧实现
        只扣了滑点、完全没扣佣金/印花税，导致年化/夏普/回撤全部偏高；
        逐笔 ret_net 扣了费、组合曲线不扣，同一份回测两套成本口径。
      · 卖出日的 close 用 pick.hold_close（已含卖出滑点），与逐笔结算同源。

      直观：组合从空仓起步，每天新进 top_n 只、同时约 hold_days 批在仓，
      十来天后建满（w=1，满仓等权），区间末尾陆续清空 → w 回落。
      所以 turnover 恰好刻画了「建满 → 清空」这个过程，中段恒满仓时换手为 0。

    返回每日一行（**首行是起点**：空仓、净值 1、daily_return=None），按交易日
    升序。这条曲线原样落 signal_backtest_daily，也正是 metrics 模块的输入 ——
    「equity / weight / daily_return」三列读回来就是那两条等长序列。
    """
    if not picks:
        return []

    # 每个信号日入选了哪些票（只算有进场价、有结算日的；未结算的连价格都没有）
    # entry 记下**实际进场价**（= pick.buy_price，已含滑点）：建仓首日的收益基准
    # 必须用它，不能再用 bar.open —— 否则「执行成本」只体现在逐笔口径，
    # 组合净值（夏普/年化/回撤的来源）会假装滑点不存在。
    by_day: Dict[str, List[str]] = {}
    entry: Dict[tuple, float] = {}
    pick_of: Dict[tuple, Dict] = {}
    for p in picks:
        if p.get("buy_price") is None:
            continue
        t, code = str(p["trade_date"]), str(p["code"])
        by_day.setdefault(t, []).append(code)
        entry[(t, code)] = float(p["buy_price"])
        pick_of[(t, code)] = p
    if not by_day:
        return []

    fee_half = float(round_trip_fee) / 2.0
    per_day: Dict[str, List[float]] = {}
    for t, codes in by_day.items():
        for code in codes:
            p = pick_of[(t, code)]
            bs = bars.get(code) or []
            entry_date = str(p.get("entry_date") or "")
            hold_date = str(p.get("hold_date") or "")
            if entry_date and hold_date:
                fut = [b for b in bs if entry_date <= b.date <= hold_date]
            else:
                # 兼容旧合成 pick（没有 entry_date/hold_date）：按 T+1 起持有 hold_days 根
                fut = [b for b in bs if b.date > t][:hold_days]
            if not fut:
                continue
            ref: Optional[float] = None
            last_date = hold_date or fut[-1].date
            for i, b in enumerate(fut):
                # 建仓首日：以**实际进场价**（含滑点）为基准；其后退化为收盘对收盘。
                base = entry[(t, code)] if i == 0 else ref
                close = float(b.close)
                if b.date == last_date and p.get("hold_close") is not None:
                    close = float(p["hold_close"])   # 实际卖出价（含卖出滑点）
                r = (close / base - 1.0) if (base and base > 0) else 0.0
                if i == 0:
                    r -= fee_half
                if b.date == last_date:
                    r -= fee_half
                per_day.setdefault(b.date, []).append(r)
                ref = close

    if not per_day:
        return []

    denom = float(int(top_n) * int(hold_days))
    base_date = str(days[0]) if days else min(by_day)
    rows: List[Dict] = [{
        "trade_date": base_date, "equity": 1.0, "position_value": 0.0,
        "weight": 0.0, "daily_return": None, "holding_count": 0,
        "note": "起点：组合空仓，净值 1",
    }]
    equity = 1.0
    for day in sorted(per_day):
        rs = per_day[day]
        k = len(rs)
        weight = min(1.0, k / denom) if denom > 0 else 0.0
        # R_t = w_t × mean(r_i) = Σr_i / (top_n×hold_days)；分母为 0 时退化为 0。
        r = (sum(rs) / denom) if denom > 0 else 0.0
        equity *= (1.0 + r)
        rows.append({
            "trade_date": day, "equity": equity,
            "position_value": weight * equity, "weight": weight,
            "daily_return": r, "holding_count": k, "note": None,
        })
    return rows


def run_backtest(start_date: Optional[str] = None, end_date: Optional[str] = None, *,
                 cfg: Optional[dict] = None, db: Optional[str] = None,
                 pool: Optional[str] = None, top_n: Optional[int] = None,
                 hold_days: Optional[int] = None,
                 source_order: Optional[str] = None,
                 use_regime: bool = True,
                 fee_rate: Optional[float] = None,
                 quiet: bool = False) -> BacktestResult:
    """跑一次历史回测并落库。返回汇总结果。

    ⚠️ DEPRECATED（2026-10-20，任务卡 102 活1）：本函数不再是对外回测入口，
       请用 `quant.signals.canonical_backtest.run_backtest`（研究线引擎 +
       滑点 + 独立复算 + 账本）。保留本函数只为历史数据与旧自检可比。

    use_regime：True（默认）= 市场状态自适应因子方向；False = 纯默认方向（纯反转口径），
                用于量化「口径差」对结果的影响（与实盘接入 dir_map 前的旧口径对齐）。
    fee_rate：一次完整交易的双边费率；不填则读配置「信号.回测双边费率」，默认 0.0016。
    """
    warnings.warn(
        "signals/backtest_core.run_backtest 已退役（2026-10-20）：短样本回测不再作为"
        "回测引擎使用，请改用 quant.signals.canonical_backtest.run_backtest。"
        "本次调用仍会执行，但结果只作历史对照，不作为决策依据。",
        DeprecationWarning, stacklevel=2)
    cfg = cfg if cfg is not None else signal_env.load_cfg()
    db_path = signal_env.resolve_db(cfg, db)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        _init_schema(conn)
        pguard.guard_params("backtest", cfg=cfg, conn=conn)
        # 执行成本：滑点模型；默认 bps=0（= 零滑点，等价于改造前的口径）
        slip_model = slip_mod.validate(pguard.resolve_params(cfg=cfg)["slippage_model"])
        # 区间默认值：end=最近开市日；start=end 往前约 120 个交易日。
        lo, hi = sp.calendar_bounds(conn)
        if not lo:
            raise BacktestError("交易日历表是空的：先跑一次数据层（src\\quant\\data\\run_daily_data_layer.bat）再来。")
        end_day = sp.resolve_trade_date(conn, end_date) if end_date else sp.last_open_day(conn, hi)
        if not end_day:
            raise BacktestError("交易日历里找不到可用的结束日（%s 之前没有任何开市日）" % hi)
        if start_date:
            start_day = sp.resolve_trade_date(conn, start_date)
        else:
            days = trading_days_between(conn, lo, end_day)
            start_day = days[-121] if len(days) > 121 else days[0]
        if start_day > end_day:
            raise BacktestError("起始日 %s 晚于结束日 %s，区间不对" % (start_day, end_day))

        top_n_val = int(top_n if top_n is not None
                        else signal_env.cget_int(cfg, "信号.候选数量", DEFAULT_TOP_N))
        hold_val = int(hold_days if hold_days is not None
                       else signal_env.cget_int(cfg, "信号.回测持有交易日", DEFAULT_HOLD_DAYS))
        if hold_val < 1:
            raise BacktestError("持有期必须 >= 1 个交易日，收到 %d" % hold_val)

        # 方向口径与双边费率（都进指纹：改了就是另一条记录）
        use_regime_val = bool(use_regime)
        fee_val = float(fee_rate if fee_rate is not None
                        else signal_env.cget_float(cfg, "信号.回测双边费率",
                                                   DEFAULT_ROUND_TRIP_FEE))
        if fee_val < 0:
            raise BacktestError("双边费率不能为负，收到 %s" % fee_val)

        # 标的池（沿用信号层规则：offline 不走，回测必须真实历史）
        codes_cfg = signal_env.pool_codes(cfg, pool)
        mode = str(signal_env.cget(cfg, "信号.标的池来源", "custom"))
        uni_obj = uni.resolve_universe(mode, codes_cfg)
        # 准入硬过滤 · 第一段（代码类：北交所 / 科创板），与信号层同一个函数
        uni_obj, uf = uni.filter_universe(uni_obj, code_only=True)
        codes = uni_obj.codes
        if not codes:
            raise BacktestError("标的池是空的（准入过滤后一只不剩）")
        order = qs.parse_source_order(
            source_order if source_order is not None
            else signal_env.cget(cfg, "信号.行情源优先级", ""))

        # 1) 取全区间历史日线（真实源；本机新浪/腾讯可用、东财被掐属已知）
        bars, sources_by_code, failures = fetch_history_bars(
            codes, start_day, end_day, uni_obj.name_of, order)
        if not bars:
            raise BacktestError(
                "历史行情一个标的都没取到（%s）。本机东方财富接口被掐属已知，"
                "新浪/腾讯可用；若也失败请先查网络。" % "、".join(failures[:5]))
        have = sorted(bars.keys())
        # 准入硬过滤 · 第二段（高价 < 即收盘价 >= 100 剔）：池在整个回测区间固定，
        # 若拿区间末价格判，等于用未来信息挑池子；这里按「区间内第一根 K 线的收盘价」
        # 判 —— 那是建池时点已知的信息。口径写进 note，不藏。
        first_close = {}
        first_name = {}
        for c, lst in bars.items():
            for b in lst or []:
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
            codes = [c for c in codes if c in keep]
            have = sorted(bars.keys())
        if failures:
            note = "部分标的取数失败（%d/%d）：%s" % (
                len(failures), len(codes), "、".join(failures[:5]))
        else:
            note = ""
        if uf.total():                       # 准入过滤台账写进 note（可查可审计）
            note = (note + "；" if note else "") + uf.note() + "（高价按区间首日收盘价判）"
        source_label = qs.combine_source_label(sources_by_code)

        # 复权因子（2026-10-27）：因子窗口按 adj_factor 复权；成交价/收益仍用不复权。
        # 与实盘信号层同一个 build_rows 入口，避免“回测复权、实盘不复权”的口径漂移。
        try:
            adj_map = astore.load_adj_factors_for(conn, have)
        except Exception:                      # 老库没有 adj_factor 表：如实降级并标注
            adj_map = {}
        adj_note = ("因子复权：adj_factor 覆盖 %d/%d 只（缺失按 1.0；"
                    "成交价/收益仍不复权）" % (len(adj_map), len(have)))
        if not adj_map:
            adj_note = ("因子复权：adj_factor 未就位（覆盖 0/%d），本次因子窗口仍是不复权价"
                        "——除权日可能产生假跳空" % len(have))
        note = (note + "；" if note else "") + adj_note

        # 1.5) 大盘指数（sh000001）历史日线，供市场状态自适应因子方向。
        #      取数失败不致命：backtest_over_bars 收到 None 时全部回退默认方向。
        #      use_regime=False（纯默认方向口径）时根本不取指数。
        idx_bar_list: List[fl.Bar] = []
        if use_regime_val:
            index_bars: Dict[str, List[fl.Bar]] = {}
            try:
                index_bars, _, _ = fetch_history_bars(
                    ["sh000001"], start_day, end_day,
                    lambda c: "上证指数", order)
            except Exception:                  # noqa: BLE001
                index_bars = {}
            idx_bar_list = index_bars.get("sh000001", [])
            if not idx_bar_list:
                note = (note + "；" if note else "") + "指数取数失败，因子方向回退固定默认"

        # 2) 逐信号日：与当日信号完全同一套打分/可成交判定（build_rows）
        specs = fl.all_factors()
        params_map = {s.name: fl.resolve_params(s, cfg, signal_env.cget_float) for s in specs}
        days = trading_days_between(conn, start_day, end_day)
        picks = backtest_over_bars(days, bars, specs, params_map, top_n_val,
                                   hold_val, source_label, index_bars=idx_bar_list,
                                   round_trip_fee=fee_val, slippage_model=slip_model,
                                   enable_flip=use_regime_val, adj_map=adj_map)

        # 3) 汇总统计（与自检共用 summarize_picks，口径只有一份）
        stats = summarize_picks(picks)

        # 3.5) 等权组合净值曲线 → 九项指标（第五批）
        #      ★ 逐笔口径一个字没动：stats 仍是上面那份「每笔各持 N 天」的统计。
        #        这里额外产出一条**组合曲线**，只为把年化 / 夏普 / 换手算出来 ——
        #        那三项在逐笔口径下根本没有定义。
        dailies = build_portfolio_daily(days, bars, picks, top_n_val, hold_val,
                                        round_trip_fee=fee_val)
        mres = mt.compute_all([d["daily_return"] for d in dailies],
                              [d["weight"] for d in dailies])

        # 4) 幂等落库
        cprint = sp.config_fingerprint(params_map, [s.name for s in specs],
                                       {"top_n": top_n_val, "hold_days": hold_val})
        fp = fingerprint_of(start_day, end_day, have, top_n_val, hold_val,
                            params_map, [s.name for s in specs], order,
                            regime=bool(idx_bar_list), round_trip_fee=fee_val,
                            slippage=slip_model,
                            adj={"version": astore.ADJ_STORE_VERSION,
                                 "codes": len(adj_map)})
        run_id = "bt-%s-%s-%s" % (start_day.replace("-", ""),
                                  end_day.replace("-", ""), fp[4:16])
        created_at = _now_iso()
        meta = {
            "run_id": run_id, "start_date": start_day, "end_date": end_day,
            "created_at": created_at, "backtest_version": BACKTEST_VERSION,
            "signal_version": signal_env.SIGNAL_VERSION,
            "pool_source": uni_obj.source, "pool_size": len(have),
            "top_n": top_n_val, "hold_days": hold_val,
            "source_order": ",".join(s.split(":")[0] for s in order),
            "sample_count": stats["sample_count"], "win_count": stats["win_count"],
            "win_rate": stats["win_rate"], "avg_return": stats["avg_return"],
            "median_return": stats["median_return"],
            "best_return": stats["best_return"], "best_code": stats["best_code"],
            "best_date": stats["best_date"], "worst_return": stats["worst_return"],
            "worst_code": stats["worst_code"], "worst_date": stats["worst_date"],
            "pending_count": stats["pending_count"], "fingerprint": fp,
            "config_fingerprint": cprint,
            "win_count_net": stats["win_count_net"],
            "win_rate_net": stats["win_rate_net"],
            "avg_return_net": stats["avg_return_net"],
            "median_return_net": stats["median_return_net"],
            "round_trip_fee": round(fee_val, 8),
            "use_regime": 1 if use_regime_val else 0,
            # 统一指标模块（第五批）：等权组合口径。算不出 → NULL（不硬凑数）。
            "annual_return": _nan_to_none(mres["annual_return"]),
            "sharpe": _nan_to_none(mres["sharpe"]),
            "turnover_total": _nan_to_none(mres["turnover_total"]),
            "turnover_annual": _nan_to_none(mres["turnover_annual"]),
            "total_return": _nan_to_none(mres["total_return"]),
            "max_drawdown": _nan_to_none(mres["max_drawdown"]),
            "win_rate_daily": _nan_to_none(mres["win_rate_daily"]),
            "n_days": int(mres["n_days"]),
            # 滑点：零滑点留空（= 改造前口径），非零才写值并落完整模型
            "slippage_bps": (float(slip_model["bps"])
                             if not slip_mod.is_zero(slip_model) else None),
            "slippage_model_json": (slip_mod.to_json(slip_model)
                                    if not slip_mod.is_zero(slip_model) else None),
            "note": note or None,
        }
        for p in picks:
            p.update({"run_id": run_id})
        reused = _save(conn, meta, picks, dailies)

        # 4.5) 独立指标复核（第五批·批2）—— 落库之后**自动**再算一遍九项。
        #      复核脚本按**文件路径**独立加载（scripts/verify_metrics.py），
        #      不 import 指标模块、自带一份实现；超容差就把该 run 标记异常
        #      写进 monitor_heartbeat(layer='metrics')。
        #      ⚠️ 复核工具自己崩了不该把这次回测搞挂 —— verify_run 内部吞异常，
        #         只把结论（含 error）返回，由调用方展示。
        metrics_check = _verify_metrics_run(conn, "backtest", run_id,
                                            trade_date=end_day)

        return BacktestResult(
            run_id=run_id, start_date=start_day, end_date=end_day, reused=reused,
            sample_count=stats["sample_count"], win_count=stats["win_count"],
            win_rate=stats["win_rate"], avg_return=stats["avg_return"],
            median_return=stats["median_return"],
            best_return=stats["best_return"], best_code=stats["best_code"],
            best_date=stats["best_date"], worst_return=stats["worst_return"],
            worst_code=stats["worst_code"], worst_date=stats["worst_date"],
            pending_count=stats["pending_count"], hold_days=hold_val,
            top_n=top_n_val, fingerprint=fp,
            win_rate_net=stats["win_rate_net"], win_count_net=stats["win_count_net"],
            avg_return_net=stats["avg_return_net"],
            median_return_net=stats["median_return_net"],
            round_trip_fee=round(fee_val, 8), use_regime=use_regime_val,
            config_fingerprint=cprint, pool_source=uni_obj.source,
            source_order=",".join(s.split(":")[0] for s in order),
            annual_return=mres["annual_return"], sharpe=mres["sharpe"],
            turnover_total=mres["turnover_total"],
            turnover_annual=mres["turnover_annual"], n_days=int(mres["n_days"]),
            total_return=mres["total_return"], max_drawdown=mres["max_drawdown"],
            win_rate_daily=mres["win_rate_daily"],
            metrics_check=metrics_check,
            picks=picks, dailies=dailies, note=note)
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 落库（幂等）与查询
# ---------------------------------------------------------------------------
# 老库补列：新增「净收益 / 费率 / 方向口径」相关列
# （SQLite 不支持 ADD COLUMN IF NOT EXISTS，所以先查 PRAGMA 再决定加不加）
_MIGRATIONS = (
    ("signal_backtest_run", "win_count_net", "INTEGER NOT NULL DEFAULT 0"),
    ("signal_backtest_run", "win_rate_net", "REAL NOT NULL DEFAULT 0"),
    ("signal_backtest_run", "avg_return_net", "REAL NOT NULL DEFAULT 0"),
    ("signal_backtest_run", "median_return_net", "REAL NOT NULL DEFAULT 0"),
    ("signal_backtest_run", "round_trip_fee", "REAL NOT NULL DEFAULT 0"),
    ("signal_backtest_run", "use_regime", "INTEGER NOT NULL DEFAULT 1"),
    ("signal_backtest_pick", "return_pct_net", "REAL"),
    # T+1 开盘进场：老库的 pick 表要补一列存真实进场价
    ("signal_backtest_pick", "buy_price", "REAL"),
    # 2026-10-27：实际进场日（T+1 或涨停顺延后的开盘日），组合曲线据此截取
    ("signal_backtest_pick", "entry_date", "TEXT"),
    # 统一指标模块（第五批）：老库的 run 表补四列。**可空** —— 指标数学上
    # 无定义时落 NULL，不塞 0 假装有值。
    ("signal_backtest_run", "annual_return", "REAL"),
    ("signal_backtest_run", "sharpe", "REAL"),
    ("signal_backtest_run", "turnover_total", "REAL"),
    ("signal_backtest_run", "turnover_annual", "REAL"),
    # 批2 再补四列：让九项**每一项**都有落库对照物（独立复核才比得动）。
    # 同样是可空列，同样只补不改。win_rate_daily 是**组合日收益口径**的胜率，
    # 与逐笔口径的 win_rate 列并存不冲突。
    ("signal_backtest_run", "total_return", "REAL"),
    ("signal_backtest_run", "max_drawdown", "REAL"),
    ("signal_backtest_run", "win_rate_daily", "REAL"),
    ("signal_backtest_run", "n_days", "INTEGER"),
    # 第六批·滑点建模
    ("signal_backtest_run", "slippage_bps", "REAL"),
    ("signal_backtest_run", "slippage_model_json", "TEXT"),
    # 2026-10-26 巡检 #6：完整性标记。**可空**是刻意的 —— NULL = 还没判过（老库），
    # 判过才有 0/1。这样"没判"不会被误当成"不完整"，也不会被当成"完整"。
    ("signal_backtest_run", "is_complete", "INTEGER"),
    ("signal_backtest_run", "incomplete_reason", "TEXT"),
    # 2026-10-26 巡检 #11/#12/#14：偏差披露（零滑点 / 涨跌停不重放 / 幸存者偏差）。
    # 存整份 JSON 而不拆成多列：它是一段会随认知扩充的说明，不是可聚合的指标。
    ("signal_backtest_run", "bias_json", "TEXT"),
)


def _migrate_columns(conn: sqlite3.Connection) -> None:
    """给已存在的老表补新列；已有该列则跳过（幂等）。"""
    for table, col, decl in _MIGRATIONS:
        try:
            cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]
        except sqlite3.Error:
            continue
        if col not in cols:
            conn.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, decl))


def _init_schema(conn: sqlite3.Connection) -> None:
    path = signal_env.HERE / "backtest_schema.sql"
    with open(path, encoding="utf-8") as fh:
        conn.executescript(fh.read())
    _migrate_columns(conn)
    conn.commit()


def find_run(conn: sqlite3.Connection, start_date: str, end_date: str,
             fingerprint: str) -> Optional[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM signal_backtest_run WHERE start_date = ? AND end_date = ? "
        "AND fingerprint = ?",
        (str(start_date), str(end_date), str(fingerprint))).fetchone()


# 幂等重跑时允许被「数据修订」改写的汇总列（任务卡 102：修 §10.2 的「汇总冻结」）。
# 为什么可以改：指纹里编进了区间/池/参数/因子/方向/费率/滑点/版本，但**编不进行情
# 数据本身** —— 数据回补或修订后，同指纹算出来的数就是会变。旧逻辑只补 NULL、
# 绝不覆盖，于是库里留着上一版数据的结论，而重跑一遍却得另一个数：这叫「汇总冻结」，
# 比覆盖危险得多（账面上看不出它是旧的）。
# 覆盖是有前提的：只在 meta **确实带了非空新值且与旧值不同**时才写，并把差异记进
# `save_revisions()`；子表（picks / dailies）同事务先清后写，保证一行内部自洽。
_AGGREGATE_COLUMNS = (
    "pool_source", "pool_size", "top_n", "hold_days", "source_order",
    "sample_count", "win_count", "win_rate", "avg_return", "median_return",
    "best_return", "best_code", "best_date", "worst_return", "worst_code",
    "worst_date", "pending_count",
    "win_count_net", "win_rate_net", "avg_return_net", "median_return_net",
    "round_trip_fee", "use_regime",
)
_FLOAT_COLUMNS = frozenset((
    "win_rate", "avg_return", "median_return", "best_return", "worst_return",
    "win_rate_net", "avg_return_net", "median_return_net", "round_trip_fee",
))
_REVISIONS: Dict[str, List[Dict]] = {}


def save_revisions(run_id: Optional[str] = None) -> Dict[str, List[Dict]]:
    """最近一次 `_save` 里因「数据修订」被改写的汇总列（自检与人工核查用）。"""
    if run_id is None:
        return {k: list(v) for k, v in _REVISIONS.items()}
    return list(_REVISIONS.get(str(run_id), []))


def _same(col: str, old, new) -> bool:
    if old is None or new is None:
        return old is None and new is None
    if col in _FLOAT_COLUMNS:
        try:
            return abs(float(old) - float(new)) <= 1e-12 * max(1.0, abs(float(new)))
        except (TypeError, ValueError):
            return old == new
    return str(old) == str(new)


def _overwrite_stale_aggregates(conn: sqlite3.Connection, run_id: str,
                                meta: Dict) -> List[Dict]:
    """把「同指纹但数值确实变了」的汇总列改成新值，返回改了哪些（逐项 old → new）。

    meta 里没有的键（值为 None）一律**不碰** —— 这是为了让「只带新指标列的补空调用」
    （自检 B12 那种）继续走「补空不动既有数字」的老路。
    """
    cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(signal_backtest_run)")]
    if not cols:
        return []
    row = conn.execute("SELECT %s FROM signal_backtest_run WHERE run_id = ?"
                       % ", ".join(cols), (str(run_id),)).fetchone()
    if row is None:
        return []
    sets: List[str] = []
    args: List[object] = []
    changed: List[Dict] = []
    for i, col in enumerate(cols):
        if col not in _AGGREGATE_COLUMNS:
            continue
        val = meta.get(col)
        if val is None:
            continue
        old = _row_value(row, col, i)
        if _same(col, old, val):
            continue
        sets.append("%s = ?" % col)
        args.append(val)
        changed.append({"column": col, "old": old, "new": val})
    if not sets:
        return []
    args.append(str(run_id))
    conn.execute("UPDATE signal_backtest_run SET %s WHERE run_id = ?"
                 % ", ".join(sets), tuple(args))
    _REVISIONS[str(run_id)] = list(changed)
    logger.warning("同指纹 run %s 的汇总列被数据修订改写 %d 项（%s）",
                   run_id, len(changed),
                   "、".join("%s %s→%s" % (c["column"], c["old"], c["new"]) for c in changed[:4]))
    return changed


# 结论所需的最小样本数（2026-10-26 #5）：与前端「攒够 30 笔才判胜率」同一口径。
# 低于这个数的回测不是"差一点"，是**统计上说明不了任何事** —— 它可以入库留痕，但不能进汇总。
MIN_SAMPLES_FOR_CONCLUSION = 30


# ---------------------------------------------------------------------------
# 完整性（2026-10-26 巡检 #6「13/14 条 run 缺净值/年化/回撤」）
# ---------------------------------------------------------------------------
# 【要治的病】库里的回测 run 有两种"看起来有结论"的形态：
#   ① 零样本空跑（#7）—— sample_count=0，胜率 0%、收益 0%，页面上跟正常结论长得一样；
#   ② 有样本但组合指标全空（#6）—— 逐笔胜率/平均都在，**年化 / 总收益 / 最大回撤**三个
#      "这条策略赚不赚钱"的核心数字却是 NULL。
#   两种都会进同一个汇总、抢同一个"最新一次回测"的位置。
#
# 【判据只写一处】completeness_of() 是全项目唯一的"完整"定义。落库时标、老数据重算、
#   查询过滤、审计判红，全部调它 —— 四处各写一套阈值的话，改一处就漂。
#   阈值直接复用 MIN_SAMPLES_FOR_CONCLUSION（30）：与 #5 的"统计上说明不了任何事"同一条线。
#
# 【为什么 NULL 合法】老库的行在重算前没判过。NULL = 未判 ≠ 不完整 ⇒ 汇总里当"不完整"处理
#   但不谎称判过（查询用 COALESCE(is_complete,0)）。

_COMPLETENESS_COLS = ("sample_count", "pending_count", "annual_return",
                      "total_return", "max_drawdown", "n_days")


def completeness_of(d: Dict) -> Tuple[int, str]:
    """(是否完整, 不完整的理由)。`d` 需含 _COMPLETENESS_COLS 那几个键。

    完整 = 样本够 + 三个组合指标都有 + 有净值曲线（n_days>0）。
    缺任何一项 ⇒ 这条 run 只能当**探索性留痕**，不得进汇总、不得充当"最新一次回测"。
    """
    n = int(d.get("sample_count") or 0)
    if n <= 0:
        # 零样本分两种，理由必须分开写：全部未结算 ≠ 什么都没跑出来。
        if int(d.get("pending_count") or 0) > 0:
            return 0, "全部未结算（样本 0 / 挂起 %d，暂无可评估结论）" % int(d.get("pending_count"))
        return 0, "零样本（空跑，未构成结论）"
    if n < MIN_SAMPLES_FOR_CONCLUSION:
        return 0, "样本 %d < %d（探索性，统计上说明不了）" % (n, MIN_SAMPLES_FOR_CONCLUSION)
    miss = [c for c in ("annual_return", "total_return", "max_drawdown")
            if d.get(c) is None]
    if miss:
        return 0, "组合指标缺：%s" % " / ".join(miss)
    if not int(d.get("n_days") or 0):
        return 0, "没有组合净值曲线（n_days=0）"
    return 1, ""


def recompute_completeness(conn: sqlite3.Connection,
                           run_id: Optional[str] = None) -> int:
    """按库里**已存的数据**重判完整性，返回改了几行。

    刻意读库不读 meta：判的是"这条记录到底完不完整"，不是"这次调用想不想让它完整"。
    落库时调用一次、老库迁移时调用一次（可反复跑，幂等）。
    """
    sql = "SELECT run_id, %s FROM signal_backtest_run" % ", ".join(_COMPLETENESS_COLS)
    args: Tuple = ()
    if run_id:
        sql += " WHERE run_id = ?"
        args = (str(run_id),)
    changed = 0
    for row in conn.execute(sql, args).fetchall():
        d = dict(zip(("run_id",) + _COMPLETENESS_COLS, tuple(row)))
        flag, why = completeness_of(d)
        cur = conn.execute(
            "SELECT is_complete, incomplete_reason FROM signal_backtest_run WHERE run_id = ?",
            (d["run_id"],)).fetchone()
        if cur is not None and cur[0] == flag and (cur[1] or "") == why:
            continue
        conn.execute(
            "UPDATE signal_backtest_run SET is_complete = ?, incomplete_reason = ? "
            "WHERE run_id = ?", (flag, why, d["run_id"]))
        changed += 1
    if changed:
        conn.commit()
    return changed


def _write_bias_disclosure(conn: sqlite3.Connection, run_id: str) -> None:
    """按库里这一行的实际取值，写偏差披露（#11 / #12 / #14）。

    刻意**读库而不读 meta**：披露说的是"这条记录少算了什么"，
    必须以落库后的真实值为准；调用方说"我建模了滑点"不算数，列里有 bps 才算。
    """
    try:
        import bias_disclosure as bd            # 同目录模块
    except Exception:                            # noqa: BLE001
        return
    try:
        # SELECT *：披露要读的列（pool_source/pool_size/win_rate*/avg_return*）
        # 必须全都在。此前只挑了 5 列，成本判据要用的净/毛四列根本没取到，
        # `_get` 一律回落 None ⇒「费率未入库」判据在真实链路上恒不触发。
        row = conn.execute(
            "SELECT * FROM signal_backtest_run WHERE run_id = ?",
            (str(run_id),)).fetchone()
        if row is None:
            return
        # 涨跌停：信号层回测的成交口径为"次日开盘买 / 到期收盘卖"，引擎只对 close
        # 口径建模过涨跌停；这条链路**不重放**。（canonical_backtest 也是同样自述）
        # 幸存者偏差的出处由 bias_disclosure 直接读 pool_source 列判定，
        # 不再在这里用「note 含不含『当前成分』」筛一遍（那个门槛 14/14 全落空）。
        d = bd.disclosure(row, limit_move_modeled=True)
        conn.execute("UPDATE signal_backtest_run SET bias_json = ? WHERE run_id = ?",
                     (bd.to_json(d), str(run_id)))
        conn.commit()
    except sqlite3.Error:
        return


def _save(conn: sqlite3.Connection, meta: Dict, picks: Sequence[Dict],
          dailies: Sequence[Dict] = ()) -> bool:
    """落库（幂等）。

    遇到「同区间 + 同指纹」的既有 run 时**不再新增行**，按两种情况分别处理：

      A. 汇总数字与重算结果**一致**（绝大多数情况）→ 只做两件事：
         · 把第五批新加的指标列里**还是 NULL** 的补上（幂等补空，2026-10-16 拍板）；
         · 组合净值曲线若一行都没有，补落一份。
      B. 汇总数字**不一致**（数据被回补/修订过）→ 整只覆盖：
         · 汇总列按新值改写，差异逐项记进 `save_revisions()` 并发 WARNING；
         · picks / dailies 同事务先清后写（否则「新汇总 + 旧明细」自相矛盾）。

    B 是任务卡 102 补的（原 §10.2「汇总冻结」）：旧逻辑对既有列「一个字都不覆盖」，
    数据修订后库里会留着上一版结论而账面上看不出它是旧的。指纹里编不进行情数据本身，
    所以「同指纹 ⇒ 同结果」这个假设只在数据不动时成立 —— 数据动了就必须覆盖。
    """
    # ── 入库门槛（2026-10-26，#5 / #6 / #7）────────────────────────────────
    # 【要治的病】库里进过 sample_count=0 的空跑（#7），也进过净值/年化/回撤三列全空的 run（#6），
    #   于是"最新一次回测"在页面上是一个 0 笔样本的结论，还和正常 run 混在一个汇总里。
    #   门槛放在这里是**唯一入口**：只要写库就绕不过去，不依赖调用方记得检查。
    #
    #   ① **什么都没跑出来** → 直接拒绝入库（连"跑失败"都不算，是"没跑出东西"）
    #   ② 样本 < 30 → 允许入库但打 WARNING，汇总侧按探索性对待
    #   ③ 组合指标全空 → 允许入库（可能是区间太短），但进不了「完整 run」汇总
    #
    # 【"空跑"到底怎么算 · 2026-10-26 修正】最初只看 sample_count==0，结果把两种
    #   正常情况一起拒了：① 全部未结算（sample=0 但 pending>0、曲线有行）；
    #   ② 自检里专门验"组合曲线落库"的合成 run（无逐笔明细，但有曲线）。
    #   真正的空跑是**三样都没有**：没有已结算样本、没有挂起、没有净值曲线。
    #   判据按这个写 —— 门槛要拦的是"没有任何内容"，不是"样本数恰好为 0"。
    n_samples = int(meta.get("sample_count") or 0)
    n_pending = int(meta.get("pending_count") or 0)
    existing = find_run(conn, meta["start_date"], meta["end_date"], meta["fingerprint"])
    # 补空调用（2026-10-27 修）：同指纹记录已存在，本次不带 picks/dailies、
    # 只带指标列 —— 它不是"空跑"，是给老记录补 NULL 列（C11/B12 那种）。
    # 零样本门槛不该拦它，否则补空永远走不到 _backfill_metric_columns。
    backfill_only = existing is not None and not picks and not dailies
    if not backfill_only:
        if n_samples <= 0 and n_pending <= 0 and not dailies:
            logger.warning("拒绝入库：零样本 / 零挂起 / 无净值曲线（%s ~ %s）—— 什么都没跑出来，不入库",
                           meta.get("start_date"), meta.get("end_date"))
            return False
        if n_samples < MIN_SAMPLES_FOR_CONCLUSION:
            logger.warning("样本不足：%d 笔 < %d（%s ~ %s）—— 入库但只能当探索性结果，不得进汇总",
                           n_samples, MIN_SAMPLES_FOR_CONCLUSION,
                           meta.get("start_date"), meta.get("end_date"))
        if all(meta.get(k) is None for k in ("annual_return", "max_drawdown", "total_return")):
            logger.warning("组合指标全空（年化/回撤/总收益均无）：该 run 不完整，不得进「完整 run」汇总")

    if existing is not None:
        run_id = str(_row_value(existing, "run_id", 0))
        changed = _overwrite_stale_aggregates(conn, run_id, meta)
        _backfill_metric_columns(conn, run_id, meta)
        if changed:
            # 汇总变了 ⇒ 明细也得跟着变，同事务内先清后写（Q19 同一套写法）
            with conn:
                conn.execute("DELETE FROM signal_backtest_pick WHERE run_id = ?", (run_id,))
                conn.execute("DELETE FROM signal_backtest_daily WHERE run_id = ?", (run_id,))
                if picks:
                    conn.executemany(
                        "INSERT INTO signal_backtest_pick (%s) VALUES (%s)"
                        % (", ".join(PICK_COLUMNS), ", ".join("?" * len(PICK_COLUMNS))),
                        [tuple({**p, "run_id": run_id}.get(c) for c in PICK_COLUMNS)
                         for p in picks])
                if dailies:
                    _insert_dailies(conn, run_id, dailies)
        else:
            have = int(conn.execute(
                "SELECT COUNT(*) FROM signal_backtest_daily WHERE run_id = ?",
                (run_id,)).fetchone()[0])
            if have == 0 and dailies:
                _insert_dailies(conn, run_id, dailies)
        conn.commit()
        # 落完就地重判完整性（#6）：判的是"这一行到底完不完整"，所以放在写库之后，
        # 用库里的最终值算，而不是用调用方传进来的 meta。
        recompute_completeness(conn, run_id)
        # 【#11/#12/#14】回测的每个数字都要带着"它少算了什么"一起出门。
        # 落在这里而不是调用方：调用方各自记得写的话，迟早有一条忘了写。
        _write_bias_disclosure(conn, run_id)
        return True
    conn.execute(
        "INSERT INTO signal_backtest_run (%s) VALUES (%s)"
        % (", ".join(RUN_COLUMNS), ", ".join("?" * len(RUN_COLUMNS))),
        tuple(_run_value(meta, c) for c in RUN_COLUMNS))
    conn.executemany(
        "INSERT INTO signal_backtest_pick (%s) VALUES (%s)"
        % (", ".join(PICK_COLUMNS), ", ".join("?" * len(PICK_COLUMNS))),
        [tuple(p.get(c) for c in PICK_COLUMNS) for p in picks])
    if dailies:
        _insert_dailies(conn, str(meta["run_id"]), dailies)
    conn.commit()
    recompute_completeness(conn, str(meta["run_id"]))
    _write_bias_disclosure(conn, str(meta["run_id"]))
    return False


def _row_value(row, key: str, index: int):
    """从一行里取一个字段：优先按列名（sqlite3.Row），退化为按位置（普通 tuple）。

    为什么要这个：本模块的连接可能来自不同调用方 —— 主库走 sqlite3.Row，
    而自检里用的是**普通连接**（行是 tuple）。补空逻辑对两种都不能崩。
    """
    try:
        return row[key]
    except (IndexError, KeyError, TypeError):
        return row[index]


def _backfill_metric_columns(conn: sqlite3.Connection, run_id: str,
                             meta: Dict) -> int:
    """把第五批的四个指标列里「值为 NULL」的补上；已有值的**不动**（幂等补空）。

    返回补了几列。只认 NEW_METRIC_COLUMNS 里那几个名字，别的列一律不碰
    —— 既有业务数字（胜率 / 平均 / 中位 / 最好最差 …）必须原封不动。
    ★ 刻意按「列名列表 + 行下标」取值，不依赖 row_factory（见 _row_value 注释）。
    """
    cols = [str(r[1]) for r in conn.execute("PRAGMA table_info(signal_backtest_run)")]
    if not cols:
        return 0
    row = conn.execute("SELECT %s FROM signal_backtest_run WHERE run_id = ?"
                       % ", ".join(cols), (str(run_id),)).fetchone()
    if row is None:
        return 0
    sets: List[str] = []
    args: List[object] = []
    for i, col in enumerate(cols):
        if col not in NEW_METRIC_COLUMNS:
            continue
        val = meta.get(col)
        if _row_value(row, col, i) is None and val is not None:
            sets.append("%s = ?" % col)
            args.append(val)
    if not sets:
        return 0
    args.append(str(run_id))
    conn.execute("UPDATE signal_backtest_run SET %s WHERE run_id = ?"
                 % ", ".join(sets), tuple(args))
    return len(sets)


def _insert_dailies(conn: sqlite3.Connection, run_id: str,
                    dailies: Sequence[Dict]) -> None:
    """写组合净值曲线（同 run 同交易日覆盖写，天然幂等）。"""
    conn.executemany(
        "INSERT OR REPLACE INTO signal_backtest_daily (%s) VALUES (%s)"
        % (", ".join(DAILY_COLUMNS), ", ".join("?" * len(DAILY_COLUMNS))),
        [(run_id,) + tuple(d.get(c) for c in DAILY_COLUMNS[1:]) for d in dailies])


def latest_run(conn: sqlite3.Connection,
               complete_only: bool = False) -> Optional[sqlite3.Row]:
    """最近一条回测 run。

    complete_only=True 时只认**完整**的（#6）：样本达线 + 年化/总收益/最大回撤都在 + 有净值曲线。
    展示"最新一次回测"必须用这个 —— 否则最新那条可能是零样本空跑或指标全空的半成品，
    而页面上它和真结论长得一模一样（is_complete 为 NULL 的老行按"不完整"处理，
    不谎称判过：COALESCE(is_complete,0)）。
    """
    sql = ("SELECT * FROM signal_backtest_run "
           "ORDER BY end_date DESC, created_at DESC LIMIT 1")
    if complete_only:
        sql = ("SELECT * FROM signal_backtest_run WHERE COALESCE(is_complete, 0) = 1 "
               "ORDER BY end_date DESC, created_at DESC LIMIT 1")
    return conn.execute(sql).fetchone()


def latest_complete_run(conn: sqlite3.Connection) -> Optional[sqlite3.Row]:
    """最近一条**完整** run；没有就返回 None（调用方必须如实说"没有可信结论"）。"""
    return latest_run(conn, complete_only=True)


def incomplete_runs(conn: sqlite3.Connection, limit: int = 5) -> List[sqlite3.Row]:
    """不完整的 run（含理由），给"为什么没有可信结论"提供证据。"""
    return conn.execute(
        "SELECT * FROM signal_backtest_run WHERE COALESCE(is_complete, 0) = 0 "
        "ORDER BY end_date DESC, created_at DESC LIMIT ?", (int(limit),)).fetchall()


def run_picks(conn: sqlite3.Connection, run_id: str,
              limit: Optional[int] = None) -> List[sqlite3.Row]:
    sql = ("SELECT * FROM signal_backtest_pick WHERE run_id = ? "
           "ORDER BY trade_date, code")
    if limit:
        sql += " LIMIT %d" % int(limit)
    return conn.execute(sql, (str(run_id),)).fetchall()


def run_dailies(conn: sqlite3.Connection, run_id: str) -> List[sqlite3.Row]:
    """某个回测 run 的等权组合净值曲线（含起点行，按交易日升序）。"""
    return conn.execute(
        "SELECT * FROM signal_backtest_daily WHERE run_id = ? ORDER BY trade_date",
        (str(run_id),)).fetchall()


def recent_runs(conn: sqlite3.Connection, limit: int = 10) -> List[sqlite3.Row]:
    return conn.execute(
        "SELECT * FROM signal_backtest_run ORDER BY end_date DESC, created_at DESC LIMIT ?",
        (int(limit),)).fetchall()


def count_rows(conn: sqlite3.Connection, table: str) -> int:
    return int(conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()[0])
