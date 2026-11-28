# -*- coding: utf-8 -*-
"""研究线 · 执行层磨损量化（execution-wear-0.1.0）。

为什么要有这一层
----------------
专业复盘第四道软肋：执行层是空壳——"信号→真实成交"之间的摩擦至今是一笔糊涂账。
系统模拟盘撮合规则是「决策日 T 收盘下单 → T+1 开盘成交」，并且**已经**逐笔记录
`ref_devs`（决策参考价 ref_price 与成交价 fill_price 的偏差），这就是最真实的执行磨损源
（隔夜跳空 + 撮合偏差）。但：① 滑点默认 0（未标定，slippage.py 的纪律）；② 从没算过
「部分成交 / 拒单」带来的暴露漏损。

本模块按**实现短缺（Implementation Shortfall）**标准算法，把"想成交的价"与"实际成交的价"
之间的损耗量化成 bps，并叠上滑点情景与部分成交漏损。它**不改**模拟盘、也**不偷偷改**
默认滑点纪律（slippage_bps 作为参数传入，默认 0 = 系统当前口径）。

输入约定
--------
    trades : 成交明细列表，每项为 dict，至少含：
               ref_price  ：决策时参考价（T 收盘，模拟盘的 ref_price）
               fill_price ：实际成交价（T+1 开盘，可含滑点）
               side       ："buy" / "sell"
               notional   ：该笔名义成交额（元）
    slippage_bps : 额外执行滑点（单边 bp），默认 0（守系统未标定纪律；要试真实摩擦就传 5）
    partial_rate : 实际成交比例 0~1，默认 1.0（满额）；<1 表示部分成交/拒单导致的暴露漏损

⚠️ 全模块纯函数：不读库、不写库、不联网、不用全局状态。
"""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence

EXECUTION_WEAR_VERSION = "execution-wear-0.1.0"


def trade_wear_bps(ref_price: float, fill_price: float, side: str) -> Optional[float]:
    """单笔实现短缺（bps）。买贵了 / 卖便宜了 = 正磨损（亏）。

    buy  : (fill - ref) / ref × 1e4
    sell : (ref - fill) / ref × 1e4
    ref_price 非正（异常）返回 None（如实报缺失，不捏造 0）。
    """
    try:
        rp = float(ref_price)
        fp = float(fill_price)
    except (TypeError, ValueError):
        return None
    if rp <= 0:
        return None
    if side == "buy":
        return (fp - rp) / rp * 1e4
    # sell：收到的比参考价少 = 磨损
    return (rp - fp) / rp * 1e4


def aggregate(trades: Sequence[Dict],
              slippage_bps: float = 0.0,
              partial_rate: float = 1.0) -> dict:
    """汇总执行磨损。

    总磨损（bps，按名义额加权）= 延迟/撮合磨损（来自 ref vs fill）+ 滑点磨损
    （slippage_bps 单边，买卖都加）+ 部分成交漏损（(1-partial) 的暴露没建上）。

    返回：平均磨损、按边（买/卖）拆开、名义总额、漏损暴露额、是否显著。
    """
    total_notional = 0.0
    weighted = 0.0
    buy_notional = 0.0
    buy_weighted = 0.0
    sell_notional = 0.0
    sell_weighted = 0.0
    n = 0
    for t in trades:
        rp = t.get("ref_price")
        fp = t.get("fill_price")
        side = str(t.get("side") or "buy").lower()
        nt = float(t.get("notional") or 0.0)
        w = trade_wear_bps(rp, fp, side)
        if w is None or nt <= 0:
            continue
        eff = w + float(slippage_bps)  # 滑点单边，买卖都增损耗
        total_notional += nt
        weighted += eff * nt
        n += 1
        if side == "buy":
            buy_notional += nt
            buy_weighted += eff * nt
        else:
            sell_notional += nt
            sell_weighted += eff * nt

    if total_notional <= 0:
        return {"avg_wear_bps": None, "n_trades": n, "total_notional": 0.0,
                "buy_wear_bps": None, "sell_wear_bps": None,
                "slippage_bps": slippage_bps, "partial_rate": partial_rate,
                "missed_exposure_notional": 0.0,
                "significant": False,
                "note": "无可计量成交，无法算磨损"}

    avg = weighted / total_notional
    buy_avg = (buy_weighted / buy_notional) if buy_notional > 0 else None
    sell_avg = (sell_weighted / sell_notional) if sell_notional > 0 else None
    missed = (1.0 - float(partial_rate)) * total_notional
    # 显著：平均磨损 > 5bp（约略一笔能分辨的门槛）
    return {
        "avg_wear_bps": avg,
        "n_trades": n,
        "total_notional": total_notional,
        "buy_wear_bps": buy_avg,
        "sell_wear_bps": sell_avg,
        "slippage_bps": slippage_bps,
        "partial_rate": partial_rate,
        "missed_exposure_notional": missed,
        "significant": avg is not None and avg > 5.0,
        "note": "avg_wear_bps>5 视为不可忽略的执行磨损；missed_exposure=未成交暴露额",
    }


def scenario_sweep(trades: Sequence[Dict],
                   slippage_grid: Optional[Sequence[float]] = None,
                   partial_grid: Optional[Sequence[float]] = None) -> dict:
    """对一组滑点档 / 部分成交档分别算磨损，摊开"摩擦吃多少才伤"。

    默认：滑点 [0,5,10,20]bp、部分成交 [1.0,0.9,0.8]。
    """
    if slippage_grid is None:
        slippage_grid = [0.0, 5.0, 10.0, 20.0]
    if partial_grid is None:
        partial_grid = [1.0, 0.9, 0.8]
    rows = []
    for sp in slippage_grid:
        for pr in partial_grid:
            a = aggregate(trades, slippage_bps=sp, partial_rate=pr)
            rows.append({
                "slippage_bps": sp,
                "partial_rate": pr,
                "avg_wear_bps": a["avg_wear_bps"],
                "missed_exposure_notional": a["missed_exposure_notional"],
                "significant": a["significant"],
            })
    return {"version": EXECUTION_WEAR_VERSION, "grid": rows}


__all__ = [
    "EXECUTION_WEAR_VERSION",
    "trade_wear_bps",
    "aggregate",
    "scenario_sweep",
]
