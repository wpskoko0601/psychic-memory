# -*- coding: utf-8 -*-
"""横截面中性化（neutralize-0.1.0，2026-10-23 甲方拍板：从「无数据」移进「排期」）。

【为什么有这个模块】
因子 IC 可能只是行业/市值暴露的影射（例如某段时间银行股集体高分 →
「因子」其实在赌行业）。中性化 = 把行业与市值的影响从因子值里抠掉，
再看剩下的部分还有没有预测力。抠掉后仍显著，证据才干净。

【两个动作（顺序固定：先行业、后市值）】
1. industry_demean   行业去均值：因子值减去所在行业的组内均值。
   单例行业（组内只有 1 只）去均值后恒为 0 —— 组内没有横截面信息，
   如实归零并在 meta 里计数，不假装它有残差。
2. size_residual     市值残差：对 log(总市值) 做一元 OLS，取残差。
   市值用对数是标准做法（市值横截面右偏，不取对数会被巨头牵着走）。

两个动作独立可用；都给时先行业后市值（近似口径：严格做法是行业虚拟变量 +
市值一起进多元回归，两步法在行业与市值不正交时会有少量残余——结论里要标）。

【纪律】
本模块只做数学，不取数、不联网、不落库——行业表/市值序列的取数与缓存在
scripts/neutralize_check.py。与 ic_metrics 同一范式：可被纯 math 复算。
"""
from __future__ import annotations

import math
from typing import Dict, Optional, Tuple

__all__ = ["NEUTRALIZE_VERSION", "industry_demean", "size_residual",
           "neutralize_cross_section"]

NEUTRALIZE_VERSION = "neutralize-0.1.0"
_MIN_OLS_N = 10          # 市值回归最少样本（太少回归没有意义）


def industry_demean(values: Dict[str, Optional[float]],
                    groups: Dict[str, str]) -> Tuple[Dict[str, Optional[float]], dict]:
    """行业去均值：residual[code] = value[code] − mean(所在行业的因子值)。

    groups: code -> 行业名。没有行业归属的 code 也不处理（原样保留），
    计入 meta["no_group"]。因子值缺值（None）的不进组内均值、输出仍为 None。
    返回 (残差表, meta)；meta 记 group_count / singleton / no_group 三个计数。
    """
    means: Dict[str, float] = {}
    counts: Dict[str, int] = {}
    bucket: Dict[str, list] = {}
    for code, v in values.items():
        g = groups.get(code)
        if g is None or v is None:
            continue
        bucket.setdefault(g, []).append(v)
    for g, xs in bucket.items():
        counts[g] = len(xs)
        means[g] = sum(xs) / len(xs)
    out: Dict[str, Optional[float]] = {}
    n_single = n_no_group = 0
    for code, v in values.items():
        g = groups.get(code)
        if g is None or v is None or g not in means:
            if g is None:
                n_no_group += 1
            out[code] = v
            continue
        if counts[g] < 2:
            out[code] = 0.0            # 单例行业：组内无横截面信息，如实归零
            n_single += 1
            continue
        out[code] = v - means[g]
    meta = {"group_count": len(bucket), "singleton": n_single, "no_group": n_no_group}
    return out, meta


def size_residual(values: Dict[str, Optional[float]],
                  sizes: Dict[str, float]) -> Tuple[Dict[str, Optional[float]], dict]:
    """市值残差：value 对 log(size) 一元 OLS 后取残差。

    sizes: code -> 总市值（单位不敏感，取对数后只有斜率意义）。
    样本 < 10 或 log(size) 无变异 → 退化为不中性化（原样返回），meta 给原因。
    缺市值的 code 原样保留并计入 meta["no_size"]。
    """
    xs: list = []
    ys: list = []
    cs: list = []
    n_no_size = 0
    for code, v in values.items():
        s = sizes.get(code)
        if v is None or s is None or s <= 0:
            if s is None:
                n_no_size += 1
            continue
        xs.append(math.log(float(s)))
        ys.append(float(v))
        cs.append(code)
    meta: dict = {"n": len(cs), "no_size": n_no_size, "applied": False, "reason": ""}
    if len(cs) < _MIN_OLS_N:
        meta["reason"] = "样本 %d < %d，市值中性化退化为不处理" % (len(cs), _MIN_OLS_N)
        return dict(values), meta
    n = len(xs)
    mx = sum(xs) / n
    my = sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 0:
        meta["reason"] = "log(市值) 无变异，市值中性化退化为不处理"
        return dict(values), meta
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    beta = sxy / sxx
    alpha = my - beta * mx
    out: Dict[str, Optional[float]] = {}
    for code, v in values.items():
        s = sizes.get(code)
        if code in cs and v is not None and s is not None and s > 0:
            out[code] = float(v) - (alpha + beta * math.log(float(s)))
        else:
            out[code] = v
    meta.update({"applied": True, "beta": round(beta, 8)})
    return out, meta


def neutralize_cross_section(values: Dict[str, Optional[float]],
                             groups: Optional[Dict[str, str]] = None,
                             sizes: Optional[Dict[str, float]] = None,
                             ) -> Tuple[Dict[str, Optional[float]], dict]:
    """入口：先行业去均值（给了 groups 才做），再市值残差（给了 sizes 才做）。

    返回 (残差表, meta)；meta["steps"] 依次记录每步的计数/是否生效。
    两个都没给 → 原样返回（meta 标 applied 均为 False）。
    """
    out = dict(values)
    meta: dict = {"version": NEUTRALIZE_VERSION, "steps": []}
    if groups:
        out, m1 = industry_demean(out, groups)
        meta["steps"].append({"step": "industry_demean", **m1})
    if sizes:
        out, m2 = size_residual(out, sizes)
        meta["steps"].append({"step": "size_residual", **m2})
    return out, meta
