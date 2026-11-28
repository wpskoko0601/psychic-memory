# -*- coding: utf-8 -*-
"""IC 指标层（ic-metrics-0.1.0，2026-10-23 审计整改）。

【为什么有这个模块】
「准确性」的正确定义是**样本外对个股未来收益的预测力**，不是回测数字好看、
也不是账实一致（那只是过程可信）。衡量它的主指标从此只有一套：

    Rank IC          因子值与未来收益的横截面 Spearman 相关（逐日）
    ICIR             IC 均值 / IC 标准差
    t 值             ICIR × sqrt(天数)，看是否显著非零
    分层多空差       因子前 20% 组日均收益 − 后 20% 组日均收益

「pick 胜率」对排序质量不敏感、噪声大，**降级为参考**，不再是主指标。

【标签口径（审计定死）】
未来 N 日**可执行**收益 = T+1 开盘 → T+N 收盘。别再用「信号日收盘」当起点——
那等于假设信号没出来就买到了。

【成本后口径】
分层差与 IC 都同时给毛口径和「扣双边成本」口径：可执行收益里减去一次完整
往返的成本（佣金双边 + 印花 + 保守滑点）。成本后的数字才值得谈。

【纪律】
本模块只做数学，不取数、不落库、不联网——取数在 scripts/factor_screening.py，
落库/出报告在调用方。与 metrics_check.py 的独立复核范式一致：这里没有
任何项目内依赖，可以被纯 math 复算。
"""
from __future__ import annotations

import math
from typing import Dict, Optional, Sequence

__all__ = ["IC_METRICS_VERSION", "average_ranks", "rank_ic", "icir_stats",
           "quantile_spread", "evaluate_series", "evaluate_factor"]

IC_METRICS_VERSION = "ic-metrics-0.1.0"


def average_ranks(values: Sequence[float]) -> list:
    """并列取平均名次（1 起）。[10, 20, 20, 30] → [1.0, 2.5, 2.5, 4.0]"""
    order = sorted(range(len(values)), key=lambda i: values[i])
    ranks = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    return ranks


def _pearson(xs: Sequence[float], ys: Sequence[float]) -> Optional[float]:
    n = len(xs)
    if n < 3:
        return None
    mx = sum(xs) / n
    my = sum(ys) / n
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    if sxx <= 0 or syy <= 0:
        return None
    return sxy / math.sqrt(sxx * syy)


def rank_ic(factor: Dict[str, float], fwd: Dict[str, float]) -> Optional[float]:
    """当日横截面 Rank IC（Spearman）：只算两表都有的 code。

    样本 < 3 或因子全同值时返回 None（当日不进 IC 序列）。
    """
    common = [c for c in factor if c in fwd
              and factor[c] is not None and fwd[c] is not None]
    if len(common) < 3:
        return None
    fr = average_ranks([float(factor[c]) for c in common])
    rr = average_ranks([float(fwd[c]) for c in common])
    return _pearson(fr, rr)


def icir_stats(ic_series: Sequence[Optional[float]]) -> Dict[str, Optional[float]]:
    """IC 序列 → {n, ic_mean, ic_std, icir, t, positive_ratio}。

    t = ICIR × sqrt(n)（H0: IC 均值=0，近似 |t|>2 显著）。
    """
    xs = [x for x in ic_series if x is not None]
    n = len(xs)
    if n < 5:
        return {"n": n, "ic_mean": None, "ic_std": None, "icir": None,
                "t": None, "positive_ratio": None}
    mean = sum(xs) / n
    var = sum((x - mean) ** 2 for x in xs) / (n - 1)
    std = math.sqrt(var)
    icir = mean / std if std > 0 else None
    t = icir * math.sqrt(n) if icir is not None else None
    return {"n": n, "ic_mean": round(mean, 6), "ic_std": round(std, 6),
            "icir": (round(icir, 6) if icir is not None else None),
            "t": (round(t, 4) if t is not None else None),
            "positive_ratio": round(sum(1 for x in xs if x > 0) / n, 4)}


def quantile_spread(factor: Dict[str, float], fwd: Dict[str, float],
                    q: float = 0.2) -> Optional[float]:
    """当日分层多空差：因子值前 q 组平均未来收益 − 后 q 组平均。

    方向约定：因子值**大**的一组减**小**的一组（方向翻转在因子层处理，
    这里永远看裸方向）。每组至少 2 只才有效。
    """
    common = [(factor[c], fwd[c]) for c in factor
              if c in fwd and factor[c] is not None and fwd[c] is not None]
    if len(common) < 10:
        return None
    common.sort(key=lambda kv: kv[0])
    k = max(2, int(round(len(common) * q)))
    top = [y for _, y in common[-k:]]
    bot = [y for _, y in common[:k]]
    return sum(top) / len(top) - sum(bot) / len(bot)


def evaluate_series(ic_series: Sequence[Optional[float]],
                    spread_series: Sequence[Optional[float]]) -> Dict:
    """IC 序列 + 分层差序列 → 一份汇总（毛口径；成本后由调用方再算一遍）。"""
    out = {"ic": icir_stats(ic_series)}
    sp = [s for s in spread_series if s is not None]
    if len(sp) >= 5:
        mean = sum(sp) / len(sp)
        var = sum((x - mean) ** 2 for x in sp) / (len(sp) - 1)
        t = mean / math.sqrt(var) * math.sqrt(len(sp)) if var > 0 else None
        out["spread"] = {"n": len(sp), "mean": round(mean, 6),
                         "t": (round(t, 4) if t is not None else None),
                         "positive_ratio": round(sum(1 for x in sp if x > 0) / len(sp), 4)}
    else:
        out["spread"] = {"n": len(sp), "mean": None}
    return out


def evaluate_factor(per_day: Sequence[tuple],
                    round_trip_cost: float = 0.0) -> Dict:
    """一个因子的完整评估。

    per_day: [(date, factor_map{code: v}, fwd_map{code: 可执行收益}), ...]
    round_trip_cost: 一次完整往返的成本（小数，如 0.0016）。

    返回 {gross: {ic, spread}, net: {ic, spread}}：
      · 净 IC == 毛 IC（成本是常数，Spearman 秩不变）——如实同值，不是 bug；
      · 净分层差 = 毛分层差 − round_trip_cost（每期把多空篮子各调一次仓，
        实付一次往返成本；常数成本在毛差里被上下组相减抵消，所以必须
        在差值上显式扣，这才是「成本后还剩多少分层收益」的口径）。
    """
    gross_ic, gross_sp = [], []
    for _d, fmap, ymap in per_day:
        gross_ic.append(rank_ic(fmap, ymap))
        gross_sp.append(quantile_spread(fmap, ymap))
    out = {"gross": evaluate_series(gross_ic, gross_sp)}
    net_sp = [(s - round_trip_cost) if s is not None else None for s in gross_sp]
    out["net"] = evaluate_series(gross_ic, net_sp)
    return out
