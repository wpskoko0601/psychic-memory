# -*- coding: utf-8 -*-
"""研究线 · 样本外时长门槛（oos-length-gate-0.1.0）。

为什么要有这一层
----------------
专业复盘第七道软肋：样本外时长太短。系统已有 holdout_guard（把 2026-01-01 起的留出段锁成
样本外，0.3.0 起「看一眼少一眼」），但**没有「留多长才算数」的门槛**——18 天也能当样本外
结论用，一个波动就翻脸，好看成绩可能纯属运气。本模块给一个硬性长度判读：给定 holdout
段起止与一个最小样本外天数门槛（默认半年≈122 交易日），判定「当前样本外够不够长、结论
能不能信」，并算出「还差多少交易日才够」。

输入约定
--------
    holdout_start : 留出段起始日 "YYYY-MM-DD"（通常 2026-01-01）
    holdout_end   : 留出段当前末端日（通常是最后一个开市日）
    trading_days  : 区间内的**交易日总数**（由调用方从 trade_calendar 数，模块不读库）
    min_oos_days  : 最小样本外交易日门槛，默认 122（约半年，按 244 日/年）
    min_oos_months: 仅用于报告文案的「月」表述，默认 6

⚠️ 全模块纯函数：不读库、不写库、不联网、不用全局状态。
"""

from __future__ import annotations

from typing import Dict, Optional


def evaluate(holdout_start: str,
             holdout_end: str,
             trading_days: int,
             min_oos_days: int = 122,
             min_oos_months: int = 6) -> dict:
    """判定样本外时长是否够格。

    返回：trading_days、min_oos_days、差多少天、是否够长、结论文案、建议动作。
    够长 = trading_days >= min_oos_days。
    """
    try:
        td = int(trading_days)
    except (TypeError, ValueError):
        td = 0
    try:
        need = int(min_oos_days)
    except (TypeError, ValueError):
        need = 122
    if td < 0:
        td = 0
    if need < 0:
        need = 0

    enough = td >= need
    short_by = max(0, need - td)
    if enough:
        verdict = "样本外时长足够，结论可采信"
        action = "维持现状，继续滚动观察"
    else:
        verdict = "样本外时长不足，结论不可轻信（易受单段波动主导）"
        action = "继续积累样本外，至少再跑 %d 个交易日（约 %d 个月）再下结论" % (
            short_by, max(1, round(short_by / (244 / 12))))

    # 进度（0~1）
    progress = (td / need) if need > 0 else (1.0 if td > 0 else 0.0)

    return {
        "version": "oos-length-gate-0.1.0",
        "holdout_start": holdout_start,
        "holdout_end": holdout_end,
        "trading_days": td,
        "min_oos_days": need,
        "min_oos_months": min_oos_months,
        "short_by_days": short_by,
        "progress": round(progress, 4),
        "enough": enough,
        "verdict": verdict,
        "action": action,
        "note": "样本外短于半年，任何好看的留外成绩都可能是运气；门槛不可绕过",
    }


def flag_if_short(report: dict) -> Optional[str]:
    """给 diagnose 链用的便捷函数：不够长就返回一条 flag，否则 None。"""
    if not report.get("enough"):
        return ("样本外时长不足：当前 %d 交易日 < 门槛 %d（差 %d 天），"
                "留出段结论不可轻信" % (
                    report.get("trading_days", 0), report.get("min_oos_days", 0),
                    report.get("short_by_days", 0)))
    return None


__all__ = [
    "evaluate",
    "flag_if_short",
]
