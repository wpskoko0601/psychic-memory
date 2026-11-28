# -*- coding: utf-8 -*-
"""复权口径统一（adjust-0.1.0，2026-10-25 甲方第一步第 2 项）。

【甲方原话】
「一致复权：回测用后复权、信号用前复权，或统一不复权+除权调整，别混。」

【本仓现状（2026-10-25 调研结论）】
`signal_quote` 表 12 列，**没有任何复权因子列**，close/open 靠 `source` 文本标签
隐式承载复权口径。实库 3444 行全部来自新浪**不复权**（sina 无复权参数），
而腾讯源是**前复权(qfq)**、东财源在本仓代码里写死 `adjust=""`（不复权）。
回测层（`backtest_core.fetch_history_bars`）每次联网实时取数，
**源优先级降级链会让同一次回测里不同票落在不同复权口径上** —— 这正是
甲方说的"别混"，而且比"信号 vs 回测混"更隐蔽：同一层内部就混。

【本模块的决策：统一「不复权 + 显式除权调整」】
为什么不用后复权/前复权：
  · 前复权(qfq)序列**随今天的除权事件整体变化**——今天除权，昨天存的历史
    qfq 序列全部被改写 ⇒ 历史不可复现，回测结果无法冻结。
  · 后复权(hfq)序列历史稳定，但价格是"乘上历史因子"后的虚拟价，与
    实际可成交价格脱节，**T+1 开盘成交价不能用它**（成交按真实价格付钱）。
  · 不复权 = 真实成交价格，**能直接用于成交价**；除权日的价格跳空用
    **显式除权因子**修正（因子单独存、可版本化、可复算）。

【铁律（写死，改口径必须另立卡）】
1. **成交价永远用不复权**（T+1 开盘价 = 实际付的钱）。
2. **因子/IC 计算用除权调整后的序列**（adjusted_close = close × adj_factor，
   adj_factor 单调不减、起点归一到 1.0）。
3. 一旦某只票落库了 `adj_factor`，**后续所有取数必须复刻同一口径**
   （factor 缺失时按 1.0 处理并如实标注 `adj_missing`，不许静默当 1.0）。
4. 同一层（回测内）**不许出现两种复权口径** —— 取数时必须声明 adjust 口径，
   拿到的源的 adjust 与要求不符时**拒绝该源**而不是悄悄用。

【为什么不在本模块里做因子取数】
取数是 IO、算因子是数学，两者必须分开（可被纯 math 复算是本仓自检范式）。
本模块只定义：
  · 口径常量与判定函数（纯逻辑，可离线自检）
  · 调整计算（纯数学：close × factor → 收益、跳空检测）
  · 复权一致性校验（找出序列里的除权跳空）

真正的因子取数在 `src/quant/data/adjust_factor_source.py`（联网取数），
落库在 `src/quant/data/adjust_store.py`。
"""
from __future__ import annotations

import math
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

__all__ = [
    "ADJUST_VERSION",
    "ADJUST_MODE_NONE",
    "ADJUST_MODE_QFQ",
    "ADJUST_MODE_HFQ",
    "MODE_BY_SOURCE",
    "mode_of_source",
    "source_allowed_for_mode",
    "adjust_factor",
    "adjust_series",
    "detect_ex_dividend_gaps",
    "check_series_consistent",
    "ConsistencyReport",
]

ADJUST_VERSION = "adjust-0.1.0"

# 三种复权口径
ADJUST_MODE_NONE = "none"     # 不复权（真实成交价）
ADJUST_MODE_QFQ = "qfq"       # 前复权（历史会随今天除权被改写 ⇒ 不可复现）
ADJUST_MODE_HFQ = "hfq"       # 后复权（历史稳，但与真实成交价脱节）

# 源 → 它天然提供的口径（quote_source 的实际实现，不是猜的）
MODE_BY_SOURCE = {
    "sina:http-daily": ADJUST_MODE_NONE,        # sina 接口无复权参数
    "sina:stock_zh_a_daily": ADJUST_MODE_NONE,
    "tencent:http-fqkline": ADJUST_MODE_QFQ,    # URL 硬编码 qfq
    "eastmoney:stock_zh_a_hist": ADJUST_MODE_NONE,   # 代码里 adjust=""
}

# 本仓统一口径：**不复权 + 显式除权因子**。
# 取数层允许拿到的源：只有天然不复权的源可入（qfq 源要它的因子就得反推，舍）。
CANONICAL_MODE = ADJUST_MODE_NONE


def mode_of_source(source: str) -> Optional[str]:
    """取一个行情源天然提供的复权口径。未知源返回 None（不猜）。"""
    if not source:
        return None
    return MODE_BY_SOURCE.get(str(source).strip())


def source_allowed_for_mode(source: str, mode: str = CANONICAL_MODE) -> bool:
    """这个源能不能在指定口径下使用。

    ★ 这是防"混口径"的第一道闸：回测层取数时逐源判定，
      不合口径的源直接跳过（而不是取回来再凑合）。
    """
    m = mode_of_source(source)
    if m is None:
        return False
    if mode == ADJUST_MODE_NONE:
        # 不复权源可直接用；qfq 源要反推因子才能当不复权用 ⇒ 一律拒绝
        return m == ADJUST_MODE_NONE
    return m == mode


def adjust_factor(raw_close: float, adj_close: float) -> Optional[float]:
    """由「不复权价」与「除权调整后价」反解复权因子。

    adj_factor = adj_close / raw_close。任一为 0/None ⇒ 返回 None（不编数）。
    """
    try:
        rc = float(raw_close)
        ac = float(adj_close)
    except (TypeError, ValueError):
        return None
    if not (rc > 0) or not (ac > 0):
        return None
    return ac / rc


def adjust_series(bars: Sequence, factors: Dict[str, float]) -> List[Dict]:
    """把不复权序列按因子调整成除权调整后序列。

    bars：含 .date / .close（或 dict 同键）的序列，**必须按日期升序**。
    factors：date -> 复权因子（起点归一到 1.0）。缺失的日期按 1.0 处理，
             并在返回项里标 adj_missing=True（如实标注，不静默）。
    返回 list[dict]：date / raw_close / adj_factor / adj_close / adj_missing。
    """
    out: List[Dict] = []
    for b in bars:
        d = str(getattr(b, "date", "") or (b.get("date") if isinstance(b, dict) else "") or "")
        raw = getattr(b, "close", None)
        if raw is None and isinstance(b, dict):
            raw = b.get("close")
        try:
            raw = float(raw)
        except (TypeError, ValueError):
            raw = None
        f = factors.get(d)
        missing = f is None
        try:
            f = 1.0 if missing else float(f)
        except (TypeError, ValueError):
            f, missing = 1.0, True
        adj = (raw * f) if (raw is not None and raw > 0) else None
        out.append({
            "date": d,
            "raw_close": raw,
            "adj_factor": f,
            "adj_close": adj,
            "adj_missing": missing,
        })
    return out


def detect_ex_dividend_gaps(bars: Sequence, threshold: float = 0.18,
                            min_drop: float = 0.03) -> List[Dict]:
    """在**不复权**序列里找除权跳空（价格跌幅异常大）。

    判据（两条件同时成立才算除权跳空候选）：
      ① 当日收益 ≤ −threshold（默认 −18%，超过常规跌停幅度 ⇒ 不是市场跌的）
      ② 且 前收 → 当日 存在缺口：当日开盘 明显低于 前收（gap ≥ min_drop）
         —— 纯市场下跌不会在开盘就跳空这么多
    返回 list[dict]：date / prev_close / open / close / drop / gap。
    这是**候选**，不是判决：真实除权需要用公告核对（因子表为准）。
    """
    out: List[Dict] = []
    prev = None
    for b in bars:
        d = str(getattr(b, "date", "") or (b.get("date") if isinstance(b, dict) else "") or "")
        c = getattr(b, "close", None)
        o = getattr(b, "open", None)
        if c is None and isinstance(b, dict):
            c, o = b.get("close"), b.get("open")
        try:
            c = float(c)
            o = float(o)
        except (TypeError, ValueError):
            c, o = None, None
        if prev and c is not None and o is not None and prev[1] > 0:
            drop = c / prev[1] - 1.0
            gap = o / prev[1] - 1.0
            if drop <= -abs(threshold) and gap <= -abs(min_drop):
                out.append({"date": d, "prev_close": prev[1], "open": o,
                            "close": c, "drop": drop, "gap": gap})
        if c is not None and c > 0:
            prev = (d, c)
    return out


class ConsistencyReport(dict):
    """一致性校验结果（dict 子类，方便直接落 JSON）。"""


def check_series_consistent(bars: Sequence, factors: Dict[str, float],
                             max_missing_ratio: float = 0.02) -> ConsistencyReport:
    """校验一条序列的复权口径是否自洽。

    判据：
      ① 因子缺失率 ≤ max_missing_ratio（默认 2%）—— 缺太多说明因子表没覆盖，
         调整后的序列就是假的；
      ② 调整后序列不应再有除权级跳空（缺口 ≥ 3% 且当日收益 ≤ −18% 的应消失）；
      ③ 因子序列应单调不减（复权因子只增不减），否则说明因子表有错。
    结论 status：ok / missing_factors / residual_gap / non_monotonic。
    """
    n = len(bars or [])
    if n == 0:
        return ConsistencyReport(status="empty", n=0, missing_ratio=1.0,
                                 missing_dates=[], residual_gaps=[],
                                 non_monotonic=0)

    adj = adjust_series(bars, factors)
    missing_dates = [a["date"] for a in adj if a["adj_missing"]]
    missing_ratio = len(missing_dates) / float(n)

    # 因子单调性（按日期序）
    facs = [a["adj_factor"] for a in adj]
    non_mono = sum(1 for i in range(1, len(facs)) if facs[i] < facs[i - 1] - 1e-12)

    # 调整后残留跳空：拿调整后 close 反查（开盘价没有因子，只能查收盘口径）
    resid: List[Dict] = []
    prev = None
    for a in adj:
        ac = a["adj_close"]
        if prev and ac is not None and prev > 0:
            dr = ac / prev - 1.0
            if dr <= -0.18:
                resid.append({"date": a["date"], "adj_return": dr})
        if ac is not None and ac > 0:
            prev = ac

    status = "ok"
    if non_mono > 0:
        status = "non_monotonic"
    elif missing_ratio > max_missing_ratio:
        status = "missing_factors"
    elif resid:
        status = "residual_gap"

    return ConsistencyReport(
        status=status,
        n=n,
        missing_ratio=missing_ratio,
        missing_dates=missing_dates[:50],
        residual_gaps=resid[:50],
        non_monotonic=non_mono,
        adj_factor_first=facs[0] if facs else None,
        adj_factor_last=facs[-1] if facs else None,
    )
