# -*- coding: utf-8 -*-
"""canonical 回测入口（canonical-backtest-0.1.0，任务卡 102 活1/活2）。

一句话
------
**引擎唯一合法的回测入口**。引擎本体不在这里 —— 它在 `engine-data/py/` 下的
`quant_trader/backtest/engine.py`（`run_backtest`，2026-10-22 任务卡 110 从研究线
文件级迁入，逐字节同一份，`engine_sha1()` 指纹不变），本模块只做四件事：

    ① 把「同一份输入」准备好（K 线 → DataFrame，区间先过 holdout 闸门）
    ② 调引擎，拿回权益 / 仓位 / 日收益 / 成交
    ③ 输出端**强制**过两道：滑点调整 + 独立指标复算（没有开关能跳过）
    ④ 关键动作入审计账本（append-only），并能**只用账本**重放回结论

为什么引擎不放在引擎
--------------------
研究线那套引擎带 design/holdout 纪律、walk-forward、宽市场研究，是本轮合并里
唯一经过「防过拟合」实战的引擎。引擎原来的 `signals/backtest_core.py` 是短样本
回测（120 天窗口、逐笔统计），两套并存就会出现「同一个策略两个数」。故：
        引擎 = engine-data/py/quant_trader/backtest/engine.py（canonical，唯一真源）
        壳   = 本模块（取数闸门 / 滑点 / 复算 / 账本 / 对账）
        退役 = signals/backtest_core.py（deprecated，保留文件不删）

两道守卫为什么不能关
--------------------
`run_backtest()` **没有** `check=False` 之类的参数，这是刻意的：
能关掉的守卫等于没有守卫。想让复核不过就别跑；跑出来的结果一定带复核结论，
哪怕结论是「没通过」（那就如实红着交上去）。

口径（全部写进返回值，不藏）
----------------------------
· 执行模型：引擎是 **close→close 复利** —— 信号于 T 收盘算出（data.iloc[:t]，
  最晚见到 close[T]），收益却按 close[T]→close[T+1] 计。这在现实里**不可执行**：
  close 之后你买不到了，最早只能 T+1 开盘成交。等于把「决策之后那段隔夜跳空」
  白送给了策略（恰恰是最该抓不到的一段）。2026-10-23 外部审计定性后，
  本口径在报告里**显式降级为「研究口径、非可执行口径」**，不许当对外收益数引用；
  全系统唯一可执行的成交口径是模拟盘的「T+1 开盘成交」（simulation_core）。
  要把引擎本体改成 T+1 open 成交，牵动 engine_sha1 指纹与全部历史 run，另立任务卡。
· 标的池：成分股取的是**当前时点**的快照（中证/东财接口只给最新成分），
  回测历史区间含**幸存者偏差**——期间被剔除/退市的票不在池里、后调入的票被倒推
  成当年成分。在拿到逐时点成分历史（point-in-time membership）之前，
  回测收益**不可直接采信**（结论写进每份报告的 caveats）。
· 引擎自带的 `slippage_rate` 默认 10bp，引擎口径是「滑点归 slippage_model 管」，
  所以基准跑**显式置 0**，滑点另起一趟按模型跑第二遍 → 两套指标一起给出。
  另：无论模型是否标定，每次跑都**加一趟 10bp 引擎级敏感性**（sensitivity 字段），
  标注「未标定、非模型系数、仅供量级参考」——零滑点 headline 永远不单独示人。
· 滑点模型 `sides="buy"` 时引擎（按成交额双边计）无法精确表达，直接抛错，
  不退化成「差不多就行」。
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sys
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence

import pandas as pd

_HERE = os.path.dirname(os.path.abspath(__file__))          # .../src/quant/signals
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))   # 仓根
if os.path.join(ROOT, "src") not in sys.path:
    sys.path.insert(0, os.path.join(ROOT, "src"))

import factor_lib as fl                                   # noqa: E402  （同层平铺）
from quant import metrics as mt                           # noqa: E402
from quant.core import holdout_guard as hg                # noqa: E402
from quant.core import metrics_check as mcheck            # noqa: E402
from quant.core import redline_gate as rgate              # noqa: E402
from quant.core import slippage as slip_mod               # noqa: E402

CANONICAL_VERSION = "canonical-backtest-0.2.0"   # 0.2.0：load_bars 因子窗口复权（引擎本体未动）
CANONICAL_ENGINE = "quant_trader.backtest.engine:run_backtest"

# 【任务卡 110】引擎真源已迁入本仓 `engine-data/py`（文件级迁入，逐字节同一份）。
# 旧的外部仓 D:\QuantTrader 已归档删除，运行时**不许**再指向归档 zip 或旧仓路径。
# 环境变量 `CAIYUAN_ENGINE_ROOT` 仅用于「临时换一份引擎做对照」的调试场景。
VENDOR_ENGINE_ROOT = os.path.join(ROOT, "engine-data", "py")
ENGINE_FILES = ("quant_trader/backtest/engine.py",
                "quant_trader/backtest/costs.py",
                "quant_trader/backtest/metrics.py",
                "quant_trader/strategy/base.py")

REPORT_DIR = os.path.join(ROOT, "data", "backtest_runs")

_M = None          # 引擎模块缓存
_ENGINE_PATHS = {"engine": None, "costs": None, "base": None}


class CanonicalBacktestError(Exception):
    """canonical 回测层的业务异常（输入不对、引擎不可用）。"""


# ---------------------------------------------------------------------------
# 引擎装载
# ---------------------------------------------------------------------------
def engine_root() -> str:
    """引擎真源根（仓内 `engine-data/py`，任务卡 110 起）。

    环境变量 `CAIYUAN_ENGINE_ROOT` 优先，只用于调试对照；正常一律读仓内。
    仓内目录缺失 = 迁入不完整，直接抛，不回落任何外部路径。
    """
    root = os.environ.get("CAIYUAN_ENGINE_ROOT") or VENDOR_ENGINE_ROOT
    if not os.path.isdir(root):
        raise CanonicalBacktestError(
            "找不到引擎真源：%s。任务卡 110 已把研究线引擎文件级迁入本仓 "
            "`engine-data/py/`，缺它说明迁入不完整（不是外部仓没克隆）。" % root)
    return root


# 旧名保留一个月，方便过渡期脚本；内部一律走 engine_root()
tractor_root = engine_root


def ensure_path() -> str:
    root = engine_root()
    if root not in sys.path:
        sys.path.insert(0, root)
    return root


def engine():
    """回测引擎模块（仓内 engine-data，只 import 一次）。"""
    global _M
    if _M is None:
        ensure_path()
        try:
            from quant_trader.backtest import engine as mod
        except Exception as exc:                    # noqa: BLE001
            raise CanonicalBacktestError(
                "回测引擎装载失败（%s）：%s" % (type(exc).__name__, exc)) from exc
        _M = mod
    return _M


def engine_sha1() -> str:
    """四个源文件的合并指纹。引擎被人改了，这里立刻能看出来。"""
    root = engine_root()
    h = hashlib.sha1()
    for rel in ENGINE_FILES:
        p = os.path.join(root, rel.replace("/", os.sep))
        h.update(rel.encode("utf-8"))
        if os.path.isfile(p):
            with open(p, "rb") as f:
                h.update(f.read())
        else:
            h.update(b"<missing>")
    return h.hexdigest()[:12]


def strategy_class():
    ensure_path()
    from quant_trader.strategy.base import Signal, Strategy
    return Strategy, Signal


_WEIGHT_STRATEGY = None


def weight_strategy_class():
    """动态构造 `WeightStrategy` 类（必须真继承研究线 Strategy，引擎才认）。

    不能在模块顶层直接继承：那会在 import 本模块时就要求引擎真源在场，
    引擎其余层（数据/监控/审计）不该被回测引擎的可达性拖住。
    """
    global _WEIGHT_STRATEGY
    if _WEIGHT_STRATEGY is not None:
        return _WEIGHT_STRATEGY
    Strategy, Signal = strategy_class()

    class _WeightStrategy(Strategy):
        """把「一个返回目标仓位的函数」包成研究线 `Strategy`。

        引擎每根 bar 只喂 `data.iloc[:t]`（<= T），所以 `fn` 天生看不到未来。
        这里额外记下每次被调用的最后一根日期，供自检核对「决策时点 == T」。
        """

        name = "caiyuan-weight"

        def __init__(self, fn, warmup: int = 2, label: str = "weight"):
            self.fn = fn
            self._warmup = max(1, int(warmup))
            self.label = label
            self.calls: List[str] = []

        def warmup(self) -> int:                    # noqa: D401
            return self._warmup

        def generate_signal(self, history: pd.DataFrame):
            if len(history) < self._warmup:
                raise ValueError("history 长度 %d < warmup %d（引擎不该在这种长度下调用）"
                                 % (len(history), self._warmup))
            last = str(history["date"].iloc[-1])[:10]
            self.calls.append(last)
            w = self.fn(history)
            return Signal(target_position=None if w is None else float(w),
                          decision_date=pd.Timestamp(last),
                          reason="%s:%s" % (self.label, last))

    _WEIGHT_STRATEGY = _WeightStrategy
    return _WEIGHT_STRATEGY


def WeightStrategy(fn, warmup: int = 2, label: str = "weight"):
    """工厂函数（用法同构造器，便于调用方少写一行）。"""
    return weight_strategy_class()(fn, warmup, label)


def always_long(history: pd.DataFrame) -> Optional[float]:
    """样例策略：从第二根起满仓（买入持有）。用于冒烟与两引擎对账。"""
    return 1.0


# ---------------------------------------------------------------------------
# 输入准备
# ---------------------------------------------------------------------------
def frame_of(bars: Sequence[fl.Bar]) -> pd.DataFrame:
    """引擎 `fl.Bar` 序列 → 引擎要的 DataFrame（列固定，date 升序）。"""
    if not bars:
        raise CanonicalBacktestError("K 线是空的，没法回测")
    rows = [{"date": b.date, "open": b.open, "high": b.high, "low": b.low,
             "close": b.close, "volume": b.volume, "amount": b.amount} for b in bars]
    df = pd.DataFrame(rows)
    df["date"] = pd.to_datetime(df["date"])
    df = df.sort_values("date").reset_index(drop=True)
    return df


def load_bars(code: str, start: str, end: str, *, purpose: str = hg.PURPOSE_DESIGN,
              source_order: Optional[Sequence[str]] = None,
              name_of=None) -> Dict[str, Any]:
    """取数入口：**先过 holdout 闸门，再取数**（闸门不过，取数函数一次都不调）。

    取数本体复用 `signals/backtest_core.fetch_history_bars` —— 它只读不写，
    与「引擎归一」无关，不随短样本回测一起退役。

    2026-10-27：返回前按 `adj_factor` 对价格做复权（引擎是 close→close 收益，
    复权价才能保证除权日不出现假跳空）。`volume/amount` 不变，引擎只吃价格。
    adj_factor 读不到时如实返回不复权 bars，并在 `adj_note` 里写明。
    """
    import backtest_core as bt                    # 延迟 import：避免环形依赖
    info = hg.check_range(purpose, start, end)
    order = list(source_order or [])
    bars, sources, failures = hg.guarded_fetch(
        lambda s, e, **kw: bt.fetch_history_bars([code], s, e,
                                                 name_of or (lambda c: code), order),
        start, end, purpose=purpose)
    raw_bars = bars.get(code) or []
    adj_note = ""
    try:
        import sqlite3 as _sqlite3
        import adjust_store as astore
        conn = _sqlite3.connect(astore.resolve_db())
        try:
            fac = astore.load_adj_factors_for(conn, [code]).get(code) or {}
        finally:
            conn.close()
        if raw_bars and fac:
            raw_bars = fl.make_adj_window(raw_bars, fac)
            adj_note = ("因子窗口复权：adj_factor 覆盖 %d 日；价格已按后复权调整"
                        "（引擎 close→close 收益连续）" % len(fac))
        else:
            adj_note = "因子窗口复权：没有 adj_factor，按不复权价计算"
    except Exception as exc:                      # noqa: BLE001
        adj_note = ("因子窗口复权：adj_factor 读取失败（%s），按不复权价计算"
                    % type(exc).__name__)
    return {
        "code": code, "bars": raw_bars, "source": sources.get(code, ""),
        "failures": failures, "guard": info,
        "holdout_used": bool(info["crossed"]), "adj_note": adj_note,
    }


# ---------------------------------------------------------------------------
# 结果
# ---------------------------------------------------------------------------
@dataclass
class CanonicalResult:
    run_id: str
    code: str
    start_date: str
    end_date: str
    purpose: str
    holdout_used: bool
    engine_sha1: str
    metrics: Dict[str, Any]                    # 引擎原样指标（零滑点基准）
    slippage: Dict[str, Any]                   # 滑点模型 + 调整后指标 + 差额
    check: Dict[str, Any]                      # 独立复算结论（永不抛）
    sensitivity: Dict[str, Any]                # 10bp 引擎级敏感性参考（未标定，非模型系数）
    executable: Dict[str, Any]                 # 可执行口径（T+1 open→open，包装层算，不碰引擎）
    benchmark: Dict[str, Any]                  # 沪深300 买入持有基准 + 成本后超额（准确性=相对基准说）
    equity: pd.Series
    weights: pd.Series
    returns: pd.Series
    trades: pd.DataFrame
    costs: Dict[str, float] = field(default_factory=dict)
    ledger: Dict[str, Any] = field(default_factory=dict)
    report_path: Optional[str] = None
    note: str = ""

    # -- 便捷读数 --
    @property
    def ok(self) -> bool:
        """指标复核通过且滑点无冲突。注意：ok≠赚钱。"""
        return bool(self.check.get("ok")) and not self.check.get("error")

    def caveats(self) -> List[str]:
        """硬性口径警示（2026-10-23 审计；2026-10-24 二轮：头条翻成可执行口径）。

        ★ 2026-10-24（甲方审计一2）：旧版头条是 close→close 研究口径——信号 T 收盘
        算出却按 T 收盘计量，白送决策后的隔夜跳空，对外数字虚高。现 headline 一律
        取可执行口径（T+1 开盘成交，open→open，双边佣金）；close→close 降级为研究
        口径（metrics 字段，只许研究引用，不许当战绩）。"""
        return [
            "头条=可执行口径 headline 字段（T 收盘决策→T+1 开盘成交→open→open 计收益，"
            "双边佣金+卖出印花税，包装层独立计算）；metrics 字段=close→close 研究口径，"
            "非可执行，只许研究引用，不得当对外战绩",
            "标的池=当前时点成分快照：历史回测含幸存者偏差，收益不可直接采信"
            "（真修需 PIT 成分历史数据源，当前无源，已立卡挂起——见全量问题清单）",
            "滑点未标定（bps=0）：headline 为零滑点数，量级参考见 sensitivity(10bp)",
        ]

    def brief(self) -> str:
        m = self.metrics
        ex = self.executable or {}
        exm = ex.get("metrics") or {}
        return ("canonical %s ~ %s：可执行口径(T+1开盘)总收益 %.2f%%［头条］；"
                "研究口径(收盘→收盘，非可执行)总收益 %.2f%%；可执行年化 %.2f%%，MDD %.2f%%，"
                "夏普 %.2f，成交 %d 笔；滑点 %s；复算 %s；沪深300 年化超额 %s"
                % (self.start_date, self.end_date,
                   (exm.get("total_return") if exm.get("total_return") is not None else 0.0) * 100.0,
                   (m.get("total_return") or 0.0) * 100.0,
                   (exm.get("annual_return") if exm.get("annual_return") is not None else 0.0) * 100.0,
                   (exm.get("max_drawdown") if exm.get("max_drawdown") is not None else 0.0) * 100.0,
                   (exm.get("sharpe") if exm.get("sharpe") is not None else 0.0),
                   int(ex.get("trade_count") or len(self.trades)),
                   ("%g bp" % self.slippage["bps"]) if self.slippage.get("bps") else "0（未标定）",
                   "PASS" if self.check.get("ok") else "FAIL",
                   ("%.2f%%" % ((self.benchmark or {}).get("excess_annual") * 100.0))
                   if (self.benchmark or {}).get("excess_annual") is not None else "n/a"))

    def to_dict(self) -> Dict[str, Any]:
        m, sp = self.metrics, self.slippage
        ex = self.executable or {}
        exm = ex.get("metrics") or {}
        d = {
            "run_id": self.run_id, "code": self.code,
            "start_date": self.start_date, "end_date": self.end_date,
            "purpose": self.purpose, "holdout_used": self.holdout_used,
            "canonical_version": CANONICAL_VERSION,
            "canonical_engine": CANONICAL_ENGINE,
            "engine_sha1": self.engine_sha1,
            # ★ 2026-10-24（甲方审计一2）：头条翻成可执行口径。旧版头条（metrics 字段）
            # 是 close→close——信号 T 收盘算出却按 T 收盘计量，白送隔夜跳空，数字虚高。
            # headline 字段 = T+1 开盘可执行重放；metrics 字段保留为研究口径（非可执行）。
            "execution_model": ("headline=T+1 开盘成交（可执行口径，open→open，双边佣金）；"
                                "metrics 字段=close→close（研究口径，非可执行，不得当对外战绩）"),
            "caveats": self.caveats(),
            "headline": {
                "model": "T+1 open→open（可执行）",
                "metrics": _clean(exm),
                "trade_count": int(ex.get("trade_count") or 0),
                "note": ex.get("note", ""),
            },
            "metrics": _clean(m),
            "sensitivity": _clean_sensitivity(self.sensitivity),
            "executable": _clean_sensitivity(self.executable),
            "benchmark": _clean_sensitivity(self.benchmark),
            "slippage": {"bps": sp.get("bps", 0.0), "applied": sp.get("applied", False),
                         "mode": sp.get("mode", ""), "sides": sp.get("sides", ""),
                         "metrics": _clean(sp.get("metrics") or m),
                         "delta": _clean(sp.get("delta") or {})},
            "metrics_check": {k: v for k, v in self.check.items() if k != "recomputed"},
            "costs": dict(self.costs),
            "trade_count": int(len(self.trades)),
            "final_weight": float(self.weights.iloc[-1]) if len(self.weights) else 0.0,
            "final_equity": float(self.equity.iloc[-1]) if len(self.equity) else 0.0,
            "ledger": dict(self.ledger),
            "note": self.note,
        }
        return d


def _clean(d: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """指标字典转成「可 JSON 序列化」的形态：NaN/inf → None，时间戳 → 字符串。"""
    out = {}
    for k, v in (d or {}).items():
        if isinstance(v, float):
            out[k] = None if (v != v or v in (float("inf"), float("-inf"))) else round(v, 10)
        elif isinstance(v, (pd.Timestamp, dt.datetime, dt.date)):
            out[k] = str(v)[:19]
        elif isinstance(v, (tuple, list)):
            out[k] = [str(x)[:19] if isinstance(x, (pd.Timestamp, dt.datetime, dt.date)) else x
                      for x in v]
        else:
            out[k] = v
    return out


def _clean_sensitivity(s: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """敏感性字典：指标部分 _clean，其余原样（字符串/布尔）。"""
    if not s:
        return {}
    out = {k: v for k, v in s.items() if k != "metrics"}
    out["metrics"] = _clean(s.get("metrics"))
    return out


# ---------------------------------------------------------------------------
# 基准（2026-10-23 审计整改：准确性必须相对基准说——牛市里 20% 年化可能不叫准）
# ---------------------------------------------------------------------------
def _benchmark(fr: pd.DataFrame, m_base: Dict[str, Any],
               benchmark_bars: Optional[Sequence[Any]]) -> Dict[str, Any]:
    """沪深300 买入持有基准 + 绝对/年化超额。

    benchmark_bars 缺省时尝试在线取 sh000300 历史日线（失败不致命：
    benchmark.status 如实标「基准不可得」，绝不用别的指数悄悄顶替）。
    基准是纯买入持有：第一根对齐日的收盘进、最后一根收盘出，零成本零换手——
    与策略的成本口径不同一，超额天然偏保守（对策略更有利），如实标注。
    """
    bars = benchmark_bars
    if bars is None:
        try:
            import backtest_core as bt               # 延迟 import：避免环形依赖
            bench, _, _ = bt.fetch_history_bars(
                ["sh000300"], str(fr["date"].iloc[0].date()),
                str(fr["date"].iloc[-1].date()),
                lambda c: "沪深300", ["sina", "tencent"])
            bars = bench.get("sh000300", [])
        except Exception:                    # noqa: BLE001
            bars = None
    if not bars:
        return {"index": "sh000300", "status": "基准不可得（无指数数据）",
                "total_return": None, "annual_return": None,
                "excess_total": None, "excess_annual": None}
    closes = []
    by_date = {str(getattr(b, "date", ""))[:10]: float(b.close)
               for b in bars if getattr(b, "close", None)}
    for d in fr["date"]:
        key = str(d.date())[:10]
        if key in by_date:
            closes.append((key, by_date[key]))
    if len(closes) < 3:
        return {"index": "sh000300", "status": "基准不可得（区间重叠不足）",
                "total_return": None, "annual_return": None,
                "excess_total": None, "excess_annual": None}
    first_c, last_c = closes[0][1], closes[-1][1]
    b_total = last_c / first_c - 1.0
    n_days = len(closes)
    b_annual = (1.0 + b_total) ** (244 / n_days) - 1.0 if n_days else None
    s_total = float(m_base.get("total_return") or 0.0)
    s_annual = float(m_base.get("annual_return") or 0.0)
    return {"index": "sh000300",
            "status": "买入持有（首对齐日收盘进、末对齐日收盘出，零成本）",
            "start_date": closes[0][0], "end_date": closes[-1][0],
            "total_return": round(b_total, 6), "annual_return": round(b_annual, 6),
            "excess_total": round(s_total - b_total, 6),
            "excess_annual": round(s_annual - (b_annual or 0.0), 6),
            "note": "基准零成本 vs 策略含成本，超额口径对策略偏宽；"
                    "成本后超额看 executable 与基准之差更严"}


# ---------------------------------------------------------------------------
# 可执行口径（2026-10-23 审计 P0-1 收口，包装层算，引擎文件与指纹不动）
# ---------------------------------------------------------------------------
def _executable_open2open(fr: pd.DataFrame, weights: pd.Series,
                          costs: Dict[str, float], capital: float) -> Dict[str, Any]:
    """把同一份决策序列按**可执行时序**重放一遍：T 收盘决策 → T+1 开盘成交。

    引擎口径（研究口径）：R_t = w_t * (close[t]/close[t-1] − 1) —— w_t 是 t 收盘
    才算出的仓位，收益却从 close[t-1] 起算，决策时点之前的涨跌全被计入，现实里
    抓不到。本函数按现实时序重放：
        决策 w_t 于 t 收盘产出 → t+1 开盘按 w_t 调仓 → 持有到 t+2 开盘再调仓
        ⇒ 组合日收益 R'_i = w_{i−2} × (open[i]/open[i−1] − 1) − cost'_i
    费用按模拟盘同款公式（成交额×佣金 + 卖出额×印花税 + 最低佣金），**双边佣金**
    （引擎 research 口径只收单边，此处按真实 A 股口径双边都收——这也是与引擎
    费用的一处已知差异）。涨跌停限制不重放（开盘成交口径下的涨跌停语义引擎
    未建模，如实标注）。

    返回 dict：model / returns(list) / metrics(九项) / trade_count / note。
    """
    o = fr["open"].to_numpy(dtype=float)
    w = weights.to_numpy(dtype=float)          # w[t]：t 收盘决策的目标仓位（引擎对齐）
    n = len(fr)
    rets = [None] * n
    eq = [None] * n
    E = float(capital)
    eq[0] = E
    total_cost, n_trades = 0.0, 0
    comm = float(costs.get("commission_rate") or 0.0)
    stamp = float(costs.get("stamp_duty_rate") or 0.0)
    min_fee = float(costs.get("min_commission") or 0.0)

    for i in range(2, n):
        w_exec = float(w[i - 2])               # i−1 开盘执行的仓位（i−2 收盘决策）
        w_prev = float(w[i - 3]) if i >= 3 else 0.0
        delta = w_exec - w_prev
        traded = abs(delta)
        sells = max(0.0, -delta)
        cost_amt = (traded * E * comm * 2.0    # 双边佣金（真实口径）
                    + sells * E * stamp
                    + (min_fee if traded > 0 else 0.0))
        cost_frac = cost_amt / E if E != 0.0 else 0.0
        r = o[i] / o[i - 1] - 1.0 if o[i - 1] != 0 else None
        if r is None:
            rets[i] = None
            eq[i] = E
            continue
        if traded > 1e-12:
            n_trades += 1
        R = w_exec * r - cost_frac
        E = E * (1.0 + R)
        total_cost += cost_amt
        rets[i] = R
        eq[i] = E

    eff = [x for x in rets[2:] if x is not None]
    try:
        mod = mcheck.review_module()
        m = mod.recompute(eff, [0.0] * len(eff))
    except Exception as exc:                    # noqa: BLE001
        m = {"error": "%s: %s" % (type(exc).__name__, exc)}
    m["total_cost"] = total_cost
    m["trade_count"] = n_trades
    return {
        "model": "T 收盘决策→T+1 开盘成交→持有至下一执行日开盘（open→open），"
                 "费用=双边佣金+卖出印花+最低佣金（模拟盘同款公式）",
        "metrics": m,
        "final_equity": round(E, 6),
        "trade_count": n_trades,
        "note": "包装层独立重放，引擎文件未动（engine_sha1 不变）；"
                "涨跌停限制未在此口径重放（引擎仅对 close 口径建模）；"
                "佣金按真实双边口径（引擎研究口径只收单边，见 note）",
    }


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def _fingerprint(fr: pd.DataFrame, warmup: int, costs: Dict[str, float]) -> str:
    h = hashlib.sha1()
    h.update(("%s|%d|%s" % (CANONICAL_VERSION, warmup,
                            json.dumps(costs, sort_keys=True))).encode("utf-8"))
    h.update(fr["date"].astype("int64").to_numpy().tobytes())
    h.update(fr["close"].to_numpy(dtype=float).tobytes())
    return h.hexdigest()[:10]


def run_backtest(bars: Sequence[fl.Bar], strategy=None, *, code: str = "",
                 start_date: Optional[str] = None, end_date: Optional[str] = None,
                 purpose: str = hg.PURPOSE_DESIGN,
                 capital: float = 1_000_000.0,
                 commission_rate: float = 0.0003,
                 stamp_duty_rate: float = 0.0005,
                 min_commission: float = 5.0,
                 limit_enabled: bool = True,
                 slippage_model: Optional[Dict[str, Any]] = None,
                 benchmark_bars: Optional[Sequence[Any]] = None,
                 ledger: bool = True, db: Optional[str] = None,
                 report_dir: Optional[str] = None) -> CanonicalResult:
    """跑一次 canonical 回测：引擎 + 滑点 + 独立复算 + 账本，一条龙。

    `slippage_model` 传引擎 `core.slippage` 的模型字典；None / bps=0 表示
    「未标定，按零滑点跑」，此时调整后指标 == 基准指标（如实标注，不假装算过）。
    """
    eng = engine()
    Strategy, _Signal = strategy_class()
    if strategy is None:
        strategy = WeightStrategy(always_long, warmup=2, label="always_long")
    elif not isinstance(strategy, Strategy):
        raise CanonicalBacktestError(
            "strategy 必须是研究线 Strategy 实例（可用 WeightStrategy 包一个函数）")

    slip = slip_mod.validate(slippage_model if slippage_model is not None
                             else {"bps": 0})
    if not slip_mod.is_zero(slip) and str(slip.get("sides")) != "both":
        raise CanonicalBacktestError(
            "滑点 sides=%r：canonical 引擎按成交额双边计滑点，单边口径无法精确表达。"
            "要么把模型改成 sides=both，要么别用这套引擎算（不许凑合）。" % slip.get("sides"))

    fr = frame_of(bars)
    s = str(start_date or fr["date"].iloc[0].date())
    e = str(end_date or fr["date"].iloc[-1].date())
    guard = hg.check_range(purpose, s, e)
    fr = fr[(fr["date"] >= pd.Timestamp(s)) & (fr["date"] <= pd.Timestamp(e))]
    if len(fr) < 3:
        raise CanonicalBacktestError(
            "区间 %s ~ %s 只剩 %d 根 K 线，回测无意义（至少 3 根）" % (s, e, len(fr)))

    costs = {"commission_rate": float(commission_rate),
             "stamp_duty_rate": float(stamp_duty_rate),
             "min_commission": float(min_commission),
             # 引擎自带 10bp 滑点默认值；引擎口径是滑点归 slippage_model 管 → 基准跑置 0
             "slippage_rate": 0.0,
             "limit_enabled": bool(limit_enabled)}

    def _run(slippage_rate: float):
        cfg = eng.BacktestConfig(
            initial_capital=float(capital),
            costs=eng.CostsConfig(**{**costs, "slippage_rate": float(slippage_rate)}))
        algo = (WeightStrategy(strategy.fn, warmup=strategy.warmup(), label=strategy.label)
                if isinstance(strategy, weight_strategy_class()) else strategy)
        return eng.run_backtest(algo, fr, cfg)

    base = _run(0.0)
    m_base = dict(base.metrics)

    # ---- 敏感性参考（P1-4，2026-10-23 审计）：10bp 引擎级滑点，每次都跑 ----
    # 这是「零滑点 headline 永远不单独示人」的落地：即便滑点模型未标定（不许上
    # 系数，见 core/slippage.py 的自洽校验），也并列给一版带 10bp 的数做量级参考。
    # 明确标注：**不是** slippage_model 的系数、未经标定，只用于感受滑点敏感度。
    SENSITIVITY_BPS = 10.0
    sens = _run(SENSITIVITY_BPS / 10000.0)
    m_sens = dict(sens.metrics)
    sensitivity = {
        "bps": SENSITIVITY_BPS,
        "status": "未标定敏感性参考（引擎级 slippage_rate=10bp，非 slippage_model 系数）",
        "metrics": m_sens,
        "delta": {k: (m_sens.get(k) or 0.0) - (m_base.get(k) or 0.0)
                  for k in ("total_return", "annual_return", "max_drawdown", "sharpe")},
    }

    # ---- 第二道：滑点 ----
    bps = float(slip.get("bps") or 0.0)
    if bps > 0.0:
        adj = _run(bps / 10000.0)
        m_adj = dict(adj.metrics)
        delta = {k: (m_adj.get(k) or 0.0) - (m_base.get(k) or 0.0)
                 for k in ("total_return", "annual_return", "max_drawdown", "sharpe")}
        slip_info = {"bps": bps, "applied": True, "mode": slip.get("mode", ""),
                     "sides": slip.get("sides", ""), "metrics": m_adj, "delta": delta,
                     "total_cost": float(m_adj.get("total_cost") or 0.0) - float(m_base.get("total_cost") or 0.0)}
    else:
        slip_info = {"bps": 0.0, "applied": False, "mode": slip.get("mode", ""),
                     "sides": slip.get("sides", ""), "metrics": m_base, "delta": {},
                     "reason": "滑点模型未标定（bps=0），调整后指标与基准逐位相同"}

    # ---- 第三道：独立指标复算（永不抛，结论如实带回）----
    expect = {"total_return": m_base.get("total_return"),
              "annual_return": m_base.get("annual_return"),
              "max_drawdown": m_base.get("max_drawdown"),
              "sharpe": m_base.get("sharpe"),
              "win_rate_daily": m_base.get("win_rate"),      # 引擎叫 win_rate，口径是日胜率
              "turnover_total": m_base.get("turnover_total"),
              "turnover_annual": m_base.get("turnover_annual"),
              "n_days": m_base.get("n_days")}
    check = mcheck.verify_series(list(base.daily_returns), list(base.weights),
                                 expect, label="canonical")

    fp = _fingerprint(fr, strategy.warmup(), costs)
    run_id = "btc-%s-%s-%s" % (s.replace("-", ""), e.replace("-", ""), fp)
    res = CanonicalResult(
        run_id=run_id, code=code or "—", start_date=s, end_date=e,
        purpose=guard["purpose"], holdout_used=bool(guard["crossed"]),
        engine_sha1=engine_sha1(), metrics=m_base, slippage=slip_info, check=check,
        sensitivity=sensitivity,
        executable=_executable_open2open(fr, base.weights, costs, capital),
        benchmark=_benchmark(fr, m_base, benchmark_bars),
        equity=base.equity, weights=base.weights, returns=base.daily_returns,
        trades=base.trades, costs=costs)

    # ---- 账本 + 报告 ----
    if ledger:
        res.ledger = write_ledger(res, db=db)
    if report_dir is not False:
        res.report_path = write_report(res, os.path.join(report_dir or REPORT_DIR,
                                                         run_id + ".json"))
    return res


# ---------------------------------------------------------------------------
# 审计账本（回测动作入账 + 只用账本重放）
# ---------------------------------------------------------------------------
KIND_RUN = "backtest_run"
KIND_SIGNAL = "backtest_signal"


def _audit_conn(db: Optional[str]):
    # 审计层是平铺模块（`import audit_store`），要把目录挂进 sys.path；
    # 这里不 import signal_env（那是信号层的事），只补这一条，免得跨层耦合。
    audit_dir = os.path.join(ROOT, "src", "quant", "audit")
    if audit_dir not in sys.path:
        sys.path.insert(0, audit_dir)
    from quant.audit import audit_store as store
    conn = store.connect(db or os.path.join(ROOT, "data", "quant_data.db"))
    store.init_schema(conn)
    return store, conn


def _nine(m: Dict[str, Any]) -> Dict[str, Any]:
    """引擎指标 → 九项口径（胜率改叫 win_rate_daily，其余同名）。"""
    return {
        "total_return": m.get("total_return"),
        "annual_return": m.get("annual_return"),
        "max_drawdown": m.get("max_drawdown"),
        "sharpe": m.get("sharpe"),
        "win_rate_daily": m.get("win_rate"),
        "turnover_total": m.get("turnover_total"),
        "turnover_annual": m.get("turnover_annual"),
        "n_days": m.get("n_days"),
    }


def write_ledger(res: CanonicalResult, db: Optional[str] = None) -> Dict[str, Any]:
    """把一次回测的关键动作写进审计账本（append-only，唯一写入口 store.append）。

    · 每个换仓动作 → SIGNAL 事件（kind=backtest_signal）
    · 收尾 → 一份 SNAPSHOT（kind=backtest_run），带指标、复算结论、日收益序列
    同一 run_id 已记过账就**不重复写**（与模拟盘 A15 同一条纪律）。
    """
    store, conn = _audit_conn(db)
    try:
        if store.has_run(conn, res.run_id):
            return {"run_id": res.run_id, "appended": 0, "reused": True,
                    "events": store.count_events(conn, res.run_id)}
        n = 0
        for _, t in res.trades.iterrows():
            store.append("SIGNAL", res.run_id, {
                "kind": KIND_SIGNAL,
                "date": str(t["date"])[:10],
                "prev_weight": round(float(t["prev_weight"]), 10),
                "target_weight": round(float(t["new_weight"]), 10),
                "cost_frac": round(float(t["cost_frac"]), 12),
                "unfilled": bool(t["unfilled"]),
                "reason": str(t["reason"] or ""),
                "engine": CANONICAL_ENGINE,
                "engine_sha1": res.engine_sha1,
            }, conn=conn)
            n += 1
        store.append("SNAPSHOT", res.run_id, {
            "kind": KIND_RUN,
            "canonical_version": CANONICAL_VERSION,
            "engine": CANONICAL_ENGINE,
            "engine_sha1": res.engine_sha1,
            "code": res.code,
            "start_date": res.start_date, "end_date": res.end_date,
            "purpose": res.purpose, "holdout_used": res.holdout_used,
            "metrics": _clean(res.metrics),
            # 重放要按「九项口径」比，引擎那边胜率叫 win_rate，这里显式归一成
            # win_rate_daily（组合日收益口径），免得重放时两边名字对不上。
            "metrics_nine": _nine(res.metrics),
            "slippage_bps": float(res.slippage.get("bps") or 0.0),
            "metrics_check_ok": bool(res.check.get("ok")),
            "metrics_check_compared": int(res.check.get("compared") or 0),
            "trade_count": int(len(res.trades)),
            "final_weight": round(float(res.weights.iloc[-1]), 10),
            "final_equity": round(float(res.equity.iloc[-1]), 6),
            # 日收益序列：**重放要用它**。存 12 位小数，够重算出九项到 1e-9。
            "daily_returns": [None if (x != x) else round(float(x), 12)
                              for x in res.returns.tolist()],
        }, conn=conn)
        n += 1
        return {"run_id": res.run_id, "appended": n, "reused": False,
                "events": store.count_events(conn, res.run_id)}
    finally:
        conn.close()


def replay_run(run_id: str, db: Optional[str] = None) -> Dict[str, Any]:
    """**只用账本**重放一次回测，六项自检（与模拟盘那套六项对称）。

    ① seq 严格递增且无重复
    ② 全部 payload 可解析成 JSON 对象
    ③ 信号事件数 == SNAPSHOT 记的 trade_count
    ④ 末条信号的 target_weight == SNAPSHOT 记的 final_weight
    ⑤ 用 SNAPSHOT 里的日收益序列**独立重算**九项，与 SNAPSHOT 记的指标一致
    ⑥ 区间与用途自洽：purpose≠holdout 的 run 一律不许越过设计段终点
    """
    from quant.audit import audit_store as store
    store, conn = _audit_conn(db)
    try:
        rows = [dict(r) for r in store.read_events(conn, run_id=run_id)]
    finally:
        conn.close()
    checks: List[Dict[str, Any]] = []

    def add(name, ok, detail):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    seqs = [int(r["seq"]) for r in rows]
    add("① seq 无空洞/无重号",
        len(seqs) == len(set(seqs)) and seqs == sorted(seqs) and
        all(b - a == 1 for a, b in zip(seqs, seqs[1:])),
        "%d 条事件，seq %s .. %s" % (len(seqs), seqs[0] if seqs else "-", seqs[-1] if seqs else "-"))

    payloads, bad = [], []
    for r in rows:
        try:
            p = json.loads(r["payload"])
            if not isinstance(p, dict):
                raise ValueError("payload 不是对象")
            payloads.append(p)
        except Exception as exc:                    # noqa: BLE001
            bad.append("seq %s: %s" % (r["seq"], exc))
    add("② payload 全部可解析", not bad, "；".join(bad[:3]) or "%d 条均可解析" % len(payloads))

    snaps = [p for p in payloads if p.get("kind") == KIND_RUN]
    sigs = [p for p in payloads if p.get("kind") == KIND_SIGNAL]
    if not snaps:
        add("③ 信号笔数一致", False, "账本里没有 backtest_run 快照")
        add("④ 末仓位一致", False, "同上")
        add("⑤ 指标可从账本重算", False, "同上")
        add("⑥ 区间/用途自洽", False, "同上")
        return {"run_id": run_id, "ok": False, "checks": checks, "events": len(rows)}
    snap = snaps[-1]

    add("③ 信号笔数一致", len(sigs) == int(snap.get("trade_count", -1)),
        "账本信号 %d 条 / 快照记 %s 笔" % (len(sigs), snap.get("trade_count")))
    last_w = float(sigs[-1]["target_weight"]) if sigs else 0.0
    add("④ 末仓位一致", abs(last_w - float(snap.get("final_weight", 0.0))) <= 1e-12,
        "账本末仓位 %.10f / 快照 %.10f" % (last_w, float(snap.get("final_weight", 0.0))))

    rets = snap.get("daily_returns") or []
    expect = snap.get("metrics_nine") or snap.get("metrics") or {}
    try:
        mod = mcheck.review_module()
        got = mod.recompute(list(rets), [0.0] * len(rets))   # 换手项与序列无关，另比
        fails = []
        for key in ("total_return", "annual_return", "max_drawdown", "sharpe", "win_rate_daily", "n_days"):
            ok, diff, tol, how = mod.compare(key, expect.get(key), got.get(key))
            if not ok:
                fails.append("%s 偏差 %.3e（%s）" % (key, diff, how))
        add("⑤ 指标可从账本重算", not fails,
            "；".join(fails[:3]) or "六项逐项在容差内（独立实现，不 import 本项目指标模块）")
    except Exception as exc:                        # noqa: BLE001
        add("⑤ 指标可从账本重算", False, "复核工具没跑起来：%s: %s" % (type(exc).__name__, exc))

    cross = str(snap.get("end_date")) > hg.DESIGN_END
    ok6 = (not cross) or (snap.get("purpose") == hg.PURPOSE_HOLDOUT)
    add("⑥ 区间/用途自洽", ok6,
        "purpose=%s，区间 %s ~ %s" % (snap.get("purpose"), snap.get("start_date"), snap.get("end_date")))

    return {"run_id": run_id, "ok": all(c["ok"] for c in checks),
            "checks": checks, "events": len(rows)}


# ---------------------------------------------------------------------------
# 报告（对外产物：出仓前必须过红线门禁）
# ---------------------------------------------------------------------------
def write_report(res: CanonicalResult, path: str) -> str:
    """落一份回测报告 JSON —— 走 `redline_gate.write_guarded`，违规内容写不进盘。"""
    payload = res.to_dict()
    payload["generated_at"] = dt.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=False) + "\n"
    rgate.write_guarded(path, text, what="回测报告 %s" % res.run_id)
    return path


# ---------------------------------------------------------------------------
# 两引擎对跑（B2：同一份输入，只报告不裁决）
# ---------------------------------------------------------------------------
_COMPARE_ITEMS = (("total_return", "总收益"), ("annual_return", "精确年化"),
                  ("max_drawdown", "最大回撤"), ("sharpe", "夏普"),
                  ("win_rate_daily", "日胜率"), ("turnover_total", "总换手"),
                  ("turnover_annual", "年化换手"), ("n_days", "交易日数"))


def _probe_spec():
    """`_probe_always`：恒返回 1.0 的探针因子。

    只用于**让退役引擎每天都把那只票选进 top_n** —— 它不含任何投资含义，
    只是把「横截面选股」退化成「天天满仓同一只票」，好跟 canonical 的
    买入持有对上同一份输入。
    """
    return fl.FactorSpec(
        name="_probe_always", label="探针(恒正)", weight=1.0, higher_is_better=True,
        min_bars=2, unit="ratio",
        describe="引擎对账探针：任何窗口都返回 1.0，仅用于压平选股环节",
        params={}, config_map={}, compute=lambda window, p: 1.0,
        in_score=False)


def compare_engines(bars: Sequence[fl.Bar], *, code: str = "",
                    purpose: str = hg.PURPOSE_DESIGN,
                    slippage_model: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """同一份 K 线，canonical 与退役引擎各跑一遍，出对账表（**只报告不裁决**）。

    两侧口径（都写进返回值，读者自己判断差异从哪来）：
      · canonical：买入持有（第二根起 w=1），close→close 复利，成本置 0、涨跌停关闭
      · 退役引擎：pool 只有这一只票、top_n=1、hold_days=1（T+1 开盘进、当日收盘出）
    因此两者的差**不是 bug**，而是「隔夜跳空算不算进组合收益」的口径差。
    """
    import backtest_core as bt

    fr = frame_of(bars)
    s, e = str(fr["date"].iloc[0].date()), str(fr["date"].iloc[-1].date())
    can = run_backtest(bars, None, code=code, start_date=s, end_date=e,
                       purpose=purpose, commission_rate=0.0, stamp_duty_rate=0.0,
                       min_commission=0.0, limit_enabled=False,
                       slippage_model=slippage_model, ledger=False, report_dir=False)

    days = [str(d.date()) for d in fr["date"]]
    bars_map = {(code or "PROBE"): list(bars)}
    spec = _probe_spec()
    picks = bt.backtest_over_bars(days, bars_map, [spec], {spec.name: {"weight": 1.0}},
                                  top_n=1, hold_days=1, source_label="synthetic",
                                  index_bars=None, round_trip_fee=0.0, slippage_model=None)
    rows = bt.build_portfolio_daily(days, bars_map, picks, top_n=1, hold_days=1)
    legacy = mt.compute_all([r["daily_return"] for r in rows],
                            [r["weight"] for r in rows]) if rows else {}

    canon_m = {"total_return": can.metrics.get("total_return"),
               "annual_return": can.metrics.get("annual_return"),
               "max_drawdown": can.metrics.get("max_drawdown"),
               "sharpe": can.metrics.get("sharpe"),
               "win_rate_daily": can.metrics.get("win_rate"),
               "turnover_total": can.metrics.get("turnover_total"),
               "turnover_annual": can.metrics.get("turnover_annual"),
               "n_days": can.metrics.get("n_days")}
    table = []
    for key, cn in _COMPARE_ITEMS:
        a = canon_m.get(key)
        b = legacy.get(key)
        diff = None
        if isinstance(a, (int, float)) and isinstance(b, (int, float)) \
                and a == a and b == b:
            diff = float(b) - float(a)
        table.append({"key": key, "name": cn,
                      "canonical": a, "legacy": b, "diff": diff})
    return {
        "code": code or "PROBE", "start_date": s, "end_date": e,
        "purpose": can.purpose,
        "canonical": {"engine": CANONICAL_ENGINE, "sha1": can.engine_sha1,
                      "metrics": canon_m, "trades": int(len(can.trades))},
        "legacy": {"engine": "quant.signals.backtest_core（DEPRECATED）",
                   "metrics": legacy, "picks": int(len(picks))},
        "table": table,
        "note": ("canonical=买入持有 close→close（研究口径，非可执行：信号 T 收盘算出"
                 "却按 T 收盘计量，**白送决策后的隔夜跳空**）；"
                 "legacy=每日重进、T+1 开盘→当日收盘（不含隔夜跳空 = 现实可成交）。"
                 "两者差主要在隔夜跳空算不算进组合收益；"
                 "2026-10-23 审计更正：可执行性上 legacy 优于 canonical，"
                 "canonical 退役 legacy 的理由（「legacy 漏跳空所以有硬伤」）"
                 "把方向说反了——那段跳空本来就抓不到。按任务卡要求**只报告不裁决**。"),
    }


def render_compare(rep: Dict[str, Any]) -> str:
    """对账表 → 人读的文本表。"""
    L = ["引擎对账（同一份输入 · %s · %s ~ %s）" % (rep["code"], rep["start_date"], rep["end_date"]),
         "  canonical：%s（sha1 %s，成交 %d 笔）" % (rep["canonical"]["engine"],
                                                     rep["canonical"]["sha1"],
                                                     rep["canonical"]["trades"]),
         "  legacy   ：%s（逐笔 %d 笔）" % (rep["legacy"]["engine"], rep["legacy"]["picks"]),
         "  %-12s %14s %14s %14s" % ("指标", "canonical", "legacy(退役)", "差(legacy−canonical)"),
         "  " + "-" * 60]
    for r in rep["table"]:
        def _f(v, key):
            if v is None:
                return "—"
            if key == "n_days":
                return "%d" % int(v)
            return "%+.4f" % float(v)
        L.append("  %-12s %14s %14s %14s" % (r["name"], _f(r["canonical"], r["key"]),
                                             _f(r["legacy"], r["key"]), _f(r["diff"], r["key"])))
    L.append("  说明：" + rep["note"])
    return "\n".join(L)
