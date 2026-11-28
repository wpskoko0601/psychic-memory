# -*- coding: utf-8 -*-
"""复权因子取数源（adjust_factor_source-0.1.0，2026-10-25 第一步第 2 项执行层）。

【职责】
`adjust.py` 定义了「不复权 + 显式除权调整」的纪律与纯数学，但**不含取数**。
本模块负责把「除权调整因子 adj_factor」从行情源里取出来：
    adj_factor[t] = (hfq_close[t] / none_close[t]) / (hfq_close[t0] / none_close[t0])
其中 t0 是序列起点，归一化到 1.0。hfq（后复权）价相对 none（不复权）价的
比值，正是「累计除权调整因子」——单调不减，乘上真实成交价即可得到除权
调整后的可比序列，用于因子/IC 计算（成交价永远用 none）。

【源选择纪律】
本模块只用**天然不复权源（sina）**取 none，并用 sina 的 hfq 端点取后复权。
严禁从 qfq 源反推（前复权历史会随今天除权被改写，不可复现）。这与
`adjust.py` 的 CANONICAL_MODE=none 一致。

【为什么不用 akshare 的 eastmoney】
本仓 eastmoney 源被网络掐断（HTTP 一发出就 RemoteDisconnected），sina 实测
可用；akshare 的 `stock_zh_a_daily` 底层就是 sina，本机可用。

【网络鲁棒性】
- 单票失败不影响整体，返回空 dict 并在调用方记录；
- 不在这里做重试风暴，重试/节流交给 backfill 脚本统一控制。
"""
from __future__ import annotations

import time
from typing import Dict, List, Optional, Sequence, Tuple

__all__ = [
    "ADJ_VERSION",
    "to_sina_symbol",
    "fetch_daily_close",
    "fetch_adj_factor",
    "fetch_adj_factors",
    "compute_adj_factors",
]


ADJ_VERSION = "adjust_factor_source-0.1.0"


def to_sina_symbol(code: str) -> str:
    """6 位代码 → sina 符号（sh/sz/bj 前缀）。与 quote_source.to_exchange_symbol 同义。"""
    text = str(code).strip().lower()
    if text.startswith(("sh", "sz", "bj")):
        return text
    digits = "".join(ch for ch in text if ch.isdigit())
    if not digits:
        return text
    head = digits[0]
    if head == "6":
        return "sh" + digits
    if head in "0123":
        return "sz" + digits
    if head in "48":
        return "bj" + digits
    return digits


def fetch_daily_close(code: str, start_date: str, end_date: str,
                      adjust: str = "") -> Dict[str, float]:
    """取单只票某区间的日线收盘价（按 adjust 口径）。

    adjust: "" 不复权 / "hfq" 后复权 / "qfq" 前复权（本模块只用 "" 和 "hfq"）。
    返回 {date(yyyy-mm-dd): close(float)}，按日期升序由 akshare 保证。
    取数失败返回 {}（不抛，交给调用方决策）。
    """
    try:
        import akshare as ak  # 仅在取数时 import，避免无网络环境拖累模块加载
    except Exception:  # noqa: BLE001
        return {}
    try:
        sd = start_date.replace("-", "")
        ed = end_date.replace("-", "")
        df = ak.stock_zh_a_daily(
            symbol=to_sina_symbol(code),
            start_date=sd, end_date=ed, adjust=adjust or "")
        if df is None or len(df) == 0:
            return {}
        out: Dict[str, float] = {}
        for row in df.itertuples(index=False):
            d = str(getattr(row, "date", "")).strip()
            c = getattr(row, "close", None)
            try:
                c = float(c)
            except (TypeError, ValueError):
                continue
            if d and c > 0:
                out[d] = c
        return out
    except Exception:  # noqa: BLE001
        return {}


def compute_adj_factors(none_map: Dict[str, float],
                        hfq_map: Dict[str, float]) -> Dict[str, float]:
    """由（不复权收盘价, 后复权收盘价）算除权调整因子，起点归一化到 1.0。

    判据：
      · 同日期两者都要有、且 > 0，否则该日期因子缺失（标 1.0 由 store 层处理）；
      · ratio[t] = hfq[t] / none[t]；base = ratio[最早日期]；原始因子 = ratio[t]/base。
      · **强制非递减（运行最大值）**：真实累计调整因子只在除权日阶跃上升、
        平台期恒为常数，永不下降。价格的 2 位小数四舍五入会在平台期制造
        ±0.05% 的假波动，用运行最大值消除假波动、保留真实跳变。
    返回 {date: factor}（仅含两者都有的日期，单调不减）。
    """
    common = sorted(d for d in none_map if d in hfq_map
                    and none_map[d] > 0 and hfq_map[d] > 0)
    if not common:
        return {}
    base = hfq_map[common[0]] / none_map[common[0]]
    if base <= 0:
        return {}
    out: Dict[str, float] = {}
    prev = 1.0
    for d in common:
        raw = (hfq_map[d] / none_map[d]) / base
        if raw > prev:
            prev = raw
        out[d] = prev
    return out


def fetch_adj_factor(code: str, start_date: str, end_date: str,
                     *, sleep: float = 0.0) -> Dict[str, float]:
    """取单只票的除权调整因子（none + hfq 两次取数后计算）。

    sleep：两次取数之间的间隔（秒），用于轻度节流。
    返回 {} 表示取数或计算失败。
    """
    none_map = fetch_daily_close(code, start_date, end_date, adjust="")
    if not none_map:
        return {}
    if sleep > 0:
        time.sleep(sleep)
    hfq_map = fetch_daily_close(code, start_date, end_date, adjust="hfq")
    if not hfq_map:
        return {}
    return compute_adj_factors(none_map, hfq_map)


def fetch_adj_factors(codes: Sequence[str], start_date: str, end_date: str,
                      *, per_sleep: float = 0.15,
                      on_progress=None) -> Dict[str, Dict[str, float]]:
    """批量取多只票的 adj_factor。

    codes：标的代码列表。
    per_sleep：每只票之间的间隔（秒），默认 0.15，做轻度节流避免被掐。
    返回 {code: {date: factor}}，失败的票不出现在结果里（由调用方统计）。
    on_progress(code, ok, n_done, n_total)：可选进度回调。
    """
    result: Dict[str, Dict[str, float]] = {}
    n = len(codes)
    for i, code in enumerate(codes):
        fac = fetch_adj_factor(code, start_date, end_date, sleep=per_sleep)
        ok = bool(fac)
        if ok:
            result[code] = fac
        if on_progress is not None:
            on_progress(code, ok, i + 1, n)
    return result


def date_range_from_bars(bars) -> Tuple[Optional[str], Optional[str]]:
    """从现有 none 序列（含 .date）推断起止日期，供回填使用。"""
    dates = [str(getattr(b, "date", "")).strip() for b in (bars or [])]
    dates = [d for d in dates if d]
    if not dates:
        return None, None
    return min(dates), max(dates)
