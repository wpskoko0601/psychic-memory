# -*- coding: utf-8 -*-
"""研究线 · 时点 universe 与幸存者偏差量化（survivor-bias-0.1.0）。

为什么要有这一层
----------------
专业复盘第五道软肋：时点偏差 / 幸存者偏差。系统审计已明文认定「池子是当前成分，
退市/ST 漏了，成绩虚高」是事实（见 audit verify 的 A22 / 偏差披露）。系统其实已有
PIT 地基（`data/pit_universe.json`：按调样日生效的分段 `codes`），但回测若图省事用
「当前快照」而非「当时生效快照」，就会把中途被调出/退市的票（通常更差）偷偷剔除 → 成绩虚高。

本模块把这道偏差**量化**出来：给定一组「按生效日分段的可投池」(PIT) 与「当前池」，
对一组标的的历史收益，算：
  ① 当前池相对时点池的覆盖缺口（每个回测日，被当前池偷偷排除的票有哪些、占比）
  ② 被排除票的历史收益分布是否系统性低于留下来的（若是 → 当前池回测虚高）
  ③ 偏差幅度估计（被排除票的平均收益 − 留下票的平均收益，作为虚高上限量级）

纯函数、输入显式（分段时间轴 + 每只票收益序列），不读库写库、不依赖具体文件路径。

输入约定
--------
    pit_snapshots : 时点池分段，list[dict]，每项 {effective_date:str, codes:list[str]}，
                    须按 effective_date 升序（调样日生效）。这是 PIT 唯一真源。
    current_universe : 当前仍在市的代码集合（list[str] 或 set），代表「当前快照」口径。
    code_returns : dict[code -> 历史累计收益（标量，如回测区间总收益或年化）]；
                  缺失的 code 视为没数据（如实报，不顶替）。
"""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence, Tuple


def _parse_date(s: str) -> Tuple[int, int, int]:
    y, m, d = str(s)[:10].split("-")
    return int(y), int(m), int(d)


def _active_codes(pit_snapshots: Sequence[Dict], day: str) -> set:
    """day 当日生效的时点池 codes（取 effective_date <= day 的最后一段）。"""
    active = set()
    cur = None
    for snap in pit_snapshots:
        eff = str(snap.get("effective_date") or "")
        if not eff:
            continue
        if _parse_date(eff) <= _parse_date(day):
            cur = snap
        else:
            break
    if cur is not None:
        active = set(str(c) for c in (cur.get("codes") or []))
    return active


def coverage_gap(pit_snapshots: Sequence[Dict],
                current_universe: Sequence[str],
                eval_days: Sequence[str]) -> dict:
    """对每个 eval_day，算当前池相对时点池的覆盖缺口。

    被排除 = 时点池里有、当前池里没有（已退市/被调出/ST）。返回每期缺口与均值。
    """
    cur = set(str(c) for c in current_universe)
    per_day = []
    for day in eval_days:
        pit = _active_codes(pit_snapshots, day)
        if not pit:
            continue
        excluded = pit - cur
        gap = len(excluded) / len(pit) if pit else 0.0
        per_day.append({"day": day, "pit_size": len(pit),
                        "excluded": sorted(excluded), "gap_frac": gap})
    if not per_day:
        return {"per_day": [], "mean_gap_frac": 0.0, "max_gap_frac": 0.0,
                "n_days": 0, "note": "无可用时点池/评估日"}
    gaps = [p["gap_frac"] for p in per_day]
    return {"per_day": per_day,
            "mean_gap_frac": sum(gaps) / len(gaps),
            "max_gap_frac": max(gaps),
            "n_days": len(per_day),
            "note": "gap_frac=被当前池排除的票占时点池比例；越大=幸存者偏差越重"}


def bias_estimate(pit_snapshots: Sequence[Dict],
                  current_universe: Sequence[str],
                  code_returns: Dict[str, float],
                  eval_days: Sequence[str]) -> dict:
    """量化幸存者偏差幅度：被排除票 vs 留下票的历史收益差异。

    excluded_avg − included_avg（按 eval_day 平均）作为「当前池回测虚高上限量级」。
    若 excluded_avg 显著低于 included_avg → 用当前池回测系统性虚高。
    """
    cur = set(str(c) for c in current_universe)
    diffs = []
    per_day = []
    for day in eval_days:
        pit = _active_codes(pit_snapshots, day)
        if not pit:
            continue
        included, excluded = [], []
        for c in pit:
            rv = code_returns.get(str(c))
            if rv is None:
                continue
            (included if str(c) in cur else excluded).append(float(rv))
        if included and excluded:
            diff = (sum(excluded) / len(excluded)) - (sum(included) / len(included))
            diffs.append(diff)
            per_day.append({"day": day,
                            "included_avg": sum(included) / len(included),
                            "excluded_avg": sum(excluded) / len(excluded),
                            "bias_bps": diff * 1e4})
    if not diffs:
        return {"per_day": [], "mean_bias_bps": None, "n_days": 0,
                "significant": False,
                "note": "无可比日（时点池与当前池无重叠收益数据）"}
    mean_diff = sum(diffs) / len(diffs)
    # 显著：平均偏差 < -5bp（被排除票收益系统性更低 → 虚高）
    return {
        "per_day": per_day,
        "mean_bias_bps": mean_diff * 1e4,
        "n_days": len(diffs),
        "significant": mean_diff < -0.0005,
        "note": "mean_bias_bps<0 表示当前池回测虚高；量级=虚高上限",
    }


def diagnose(pit_snapshots: Sequence[Dict],
             current_universe: Sequence[str],
             code_returns: Dict[str, float],
             eval_days: Sequence[str]) -> dict:
    """聚合诊断。"""
    cov = coverage_gap(pit_snapshots, current_universe, eval_days)
    bias = bias_estimate(pit_snapshots, current_universe, code_returns, eval_days)
    flags = []
    if cov.get("max_gap_frac", 0) > 0.1:
        flags.append("覆盖缺口大：当前池最多排除时点池 %.0f%% 的票"
                     % (cov["max_gap_frac"] * 100))
    if bias.get("significant"):
        flags.append("幸存者偏差显著：当前池回测虚高约 %.0f bp"
                     % (abs(bias["mean_bias_bps"] or 0)))
    return {
        "version": "survivor-bias-0.1.0",
        "coverage": cov,
        "bias": bias,
        "flags": flags,
        "note": "结论：回测必须用 PIT 时点池，不能用当前快照",
    }


__all__ = [
    "coverage_gap",
    "bias_estimate",
    "diagnose",
]
