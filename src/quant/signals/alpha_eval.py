# -*- coding: utf-8 -*-
"""因子中性化评价层（alpha-eval-0.1.0，2026-10-25 甲方第二步）。

【甲方原话】
「• 评价指标只用 Rank IC / ICIR / 分层多空差，彻底弃用"胜率"；
  • 每个因子过行业中性 + 市值中性后再看 IC（裸 IC 里混着规模 beta 和
    行业 beta，那叫"暴露"，不叫"选股"）；
  • 对每个因子做 z-score + winsorize（你现在的 normalize_cross_section 是名次归一，
    换成 z-score）；
  • 留 IC 显著且 design 段 walk-forward 各折同号的因子。」

【事实核对（2026-10-25 调研）】
· `normalize_cross_section` **已经是 z-score + winsorize(±3σ)**（2026-10-23 审计
  已改，factor_lib.NORMALIZE_METHOD_DEFAULT = "zscore"）。甲方说的"名次归一"
  是旧口径 —— 本模块直接复用它，不重复造。
· Rank IC / ICIR / 分层多空差 **已实现**（ic_metrics.py），胜率也已降级为参考。
· **真正缺的是这一层**：现有 factor_screening.py 算的是**裸 IC**，没有中性化。
  裸 IC 里混着行业 beta（某段银行集体高分 ⇒ 因子在赌行业）和规模 beta。
  本模块补上「先中性化、再算 IC」。

【核心口径（写死）】
1. **中性化顺序固定：先行业、后市值**（与 neutralize.py 一致）。
   行业去均值 → 市值残差（对 log(总市值) 一元 OLS）。
2. **中性化在「因子值」上做，不在「收益」上做**。
   收益不做中性化 —— 我们要的是「剔除行业市值暴露后，因子还能不能预测收益」；
   如果把收益也中性化了，测出来的是"相对同行业同市值段的选股能力"，
   那更严，但不是甲方要的「裸 IC 里混着暴露」这个问题。
3. **z-score + winsorize 在中性化之前做**（顺序：winsorize → 行业去均值 →
   市值残差 → 再 z-score）。理由：行业去均值前若不截尾，一个极端值会
   把整个行业的均值拉走，残差全歪。
4. **IC 与分层差都算「中性化后」版本**，并与「中性化前」并排给出来 ——
   差值本身就是"暴露贡献"的大小（甲方原话：那叫暴露，不叫选股）。
5. 样本不足时如实报 None，**不许用 0 顶替**（0 会被当成"无 alpha"，
   而真相是"没测出来"）。

【纯 math 纪律】
本模块不取数、不落库、不联网 —— 取数在调用方（scripts/），
数学可被独立复算（同 ic_metrics / neutralize 范式）。
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

from quant.signals import ic_metrics as icm
from quant.signals import neutralize as nz

__all__ = [
    "ALPHA_EVAL_VERSION",
    "WINSOR_SIGMA",
    "winsorize_zscore",
    "neutralized_factor",
    "evaluate_neutralized",
    "compare_raw_vs_neutral",
    "MultiplicityGuard",
    "bonferroni_threshold",
    "holm_threshold",
]

ALPHA_EVAL_VERSION = "alpha-eval-0.1.0"
WINSOR_SIGMA = 3.0


# ------------------------------------------------------------ 归一（纯 math） --
def winsorize_zscore(values: Dict[str, Optional[float]],
                      sigma: float = WINSOR_SIGMA) -> Dict[str, Optional[float]]:
    """winsorize(±sigma) → z-score。**先截尾再标准化**（顺序不能反）。

    截尾界用**原始值的 mean/std** 定（不是迭代的）—— 一次截尾足够，
    迭代会过度压缩真实极值。

    None 值原样保留（不进 mean/std 统计），不算成 0。
    """
    xs = [float(v) for v in values.values() if v is not None]
    out: Dict[str, Optional[float]] = {k: (None if v is None else v) for k, v in values.items()}
    if len(xs) < 3:
        return out
    mean0 = sum(xs) / len(xs)
    std0 = math.sqrt(sum((x - mean0) ** 2 for x in xs) / len(xs))
    if std0 <= 0:
        for k in out:
            out[k] = 0.0
        return out
    lo, hi = mean0 - sigma * std0, mean0 + sigma * std0
    clipped = [min(max(x, lo), hi) for x in xs]
    mean = sum(clipped) / len(clipped)
    std = math.sqrt(sum((x - mean) ** 2 for x in clipped) / len(clipped))
    if std <= 0:
        for k in out:
            if out[k] is not None:
                out[k] = 0.0
        return out
    for k, v in out.items():
        if v is None:
            continue
        c = min(max(float(v), lo), hi)
        out[k] = (c - mean) / std
    return out


def neutralized_factor(factor: Dict[str, Optional[float]],
                       industry: Optional[Dict[str, str]] = None,
                       size: Optional[Dict[str, Optional[float]]] = None,
                       winsor: bool = True,
                       sigma: float = WINSOR_SIGMA) -> Tuple[Dict[str, Optional[float]], Dict]:
    """因子值中性化：winsorize → 行业去均值 → 市值残差。

    返回 (残差表, meta)。meta 记每一步的计数，供自检与报告如实展示。
    """
    vals = {k: (None if v is None else float(v)) for k, v in factor.items()}
    meta: Dict = {"n": len(vals)}
    if winsor:
        vals = winsorize_zscore(vals, sigma=sigma)
        meta["winsorized"] = True
    else:
        meta["winsorized"] = False

    if industry:
        vals, m1 = nz.industry_demean(vals, industry)
        meta["industry"] = m1
    else:
        meta["industry"] = None

    if size:
        vals, m2 = nz.size_residual(vals, size)
        meta["size"] = m2
    else:
        meta["size"] = None

    # 中性化完再 z-score 一次（残差尺度不同：行业去均值后 std 变了）
    vals = winsorize_zscore(vals, sigma=sigma)
    meta["final_zscore"] = True
    return vals, meta


# ------------------------------------------------------------ 评价（纯 math） --
def evaluate_neutralized(per_day: Sequence[tuple],
                          industry: Optional[Dict[str, str]] = None,
                          size_by_day: Optional[Dict[str, Dict[str, float]]] = None,
                          round_trip_cost: float = 0.0,
                          winsor: bool = True) -> Dict:
    """中性化后重算 IC / ICIR / 分层多空差。

    per_day: [(date, factor_map, fwd_map), ...]
    industry: code → 行业名（当前分类，近似）
    size_by_day: date → {code: total_mv}（市值按日取；取不到的那天用 None）
    """
    raw_ic, raw_sp = [], []
    neu_ic, neu_sp = [], []
    n_skipped = 0
    for day, fmap, ymap in per_day:
        raw_ic.append(icm.rank_ic(fmap, ymap))
        raw_sp.append(icm.quantile_spread(fmap, ymap))
        sizes = (size_by_day or {}).get(day)
        resid, _meta = neutralized_factor(fmap, industry=industry, size=sizes,
                                          winsor=winsor)
        v = icm.rank_ic(resid, ymap)
        s = icm.quantile_spread(resid, ymap)
        if v is None:
            n_skipped += 1
        neu_ic.append(v)
        neu_sp.append(s)

    net_sp = [(x - round_trip_cost) if x is not None else None for x in neu_sp]
    return {
        "raw": icm.evaluate_series(raw_ic, raw_sp),
        "neutralized": icm.evaluate_series(neu_ic, neu_sp),
        "neutralized_net": icm.evaluate_series(neu_ic, net_sp),
        "n_days": len(per_day),
        "n_skipped": n_skipped,
        "used_industry": bool(industry),
        "used_size": bool(size_by_day),
    }


def compare_raw_vs_neutral(res: Dict) -> Dict:
    """把「中性化前 vs 中性化后」并排，并给出暴露贡献。

    暴露贡献 = 裸 IC − 中性化 IC（正数 ⇒ 裸 IC 里有多少是行业/市值暴露撑的）。
    """
    raw = ((res.get("raw") or {}).get("ic") or {})
    neu = ((res.get("neutralized") or {}).get("ic") or {})
    ri, ni = raw.get("ic_mean"), neu.get("ic_mean")
    gap = (ri - ni) if (ri is not None and ni is not None) else None
    rt, nt = raw.get("t"), neu.get("t")
    raw_sig = (rt is not None and abs(rt) >= 2.0)
    neu_sig = (nt is not None and abs(nt) >= 2.0)
    if raw_sig and not neu_sig:
        verdict = "裸 IC 显著但中性化后不显著 ⇒ 主要是暴露，不是选股能力"
    elif not raw_sig and neu_sig:
        verdict = "裸 IC 不显著但中性化后显著 ⇒ 暴露掩盖了真实选股能力"
    elif raw_sig and neu_sig:
        gap_txt = ("暴露贡献小" if (gap is not None and abs(gap) < 0.02)
                   else "暴露贡献大")
        verdict = "两侧都显著 ⇒ %s（裸−中性 IC 差 %.4f）" % (gap_txt, gap or 0.0)
    else:
        verdict = "两侧都不显著 ⇒ 无可辨别的选股能力"
    return {
        "raw_ic_mean": ri, "raw_t": rt,
        "neutral_ic_mean": ni, "neutral_t": nt,
        "exposure_gap": gap,
        "raw_significant": raw_sig,
        "neutral_significant": neu_sig,
        "verdict": verdict,
    }


# ------------------------------------------------------- 多重比较（纯 math） --
def bonferroni_threshold(n_tests: int, alpha: float = 0.05) -> float:
    """Bonferroni 校正后的单尾临界 t 值（H0: IC 均值=0, df→∞ 近似）。

    n_tests：这一轮一共试了多少个组合/因子（甲方第四步要求的 TRIAL-LEDGER）。
    试得越多，门槛越高 —— 这是"多重比较校正后再看显著性"。
    """
    if n_tests < 1:
        return 0.0
    a = alpha / float(n_tests)
    # 双侧正态分位近似：用 Acklam 逆 CDF 的简化版（只求常用几个值够用）
    return _normal_quantile(1.0 - a / 2.0)


def holm_threshold(n_tests: int, alpha: float = 0.05) -> List[float]:
    """Holm–Bonferroni 逐步校正的临界值列表（比 Bonferroni 更有功效）。

    返回长度 n_tests 的列表，第 i 项是该序位假设的临界 t。
    """
    if n_tests < 1:
        return []
    out = []
    for i in range(n_tests):
        a = alpha / float(n_tests - i)
        out.append(_normal_quantile(1.0 - a / 2.0))
    return out


class MultiplicityGuard(dict):
    """多重比较守卫：把「试了多少次」记进账，并给出校正后门槛。"""


def multiplicity_guard(n_tests: int, alpha: float = 0.05) -> MultiplicityGuard:
    """记录试验次数 + 给校正门槛。

    ★ 甲方第四步原话：「全程记 TRIAL-LEDGER（试过多少组合、多少次），
      多重比较校正后再看显著性」。
    ⇒ 显著性判据必须用校正后的门槛，而不是裸 |t|>2。
    """
    bonf = bonferroni_threshold(n_tests, alpha)
    holms = holm_threshold(n_tests, alpha)
    return MultiplicityGuard(
        n_tests=int(n_tests),
        alpha=float(alpha),
        bonferroni_t=round(bonf, 4),
        holm_t=[round(x, 4) for x in holms],
        note="试验 %d 次 ⇒ 裸 |t|>2 不再够用，须过校正门槛（Bonferroni %.3f）"
             % (n_tests, bonf),
    )


# --------------------------------------------------------- 正态分位（纯 math） --
def _normal_quantile(p: float) -> float:
    """标准正态分位数（逆 CDF），Acklam 有理逼近 + 一步 Halley 修正。

    精度 ~1e-9，够用于显著性门槛。
    """
    if p <= 0.0:
        return -8.0
    if p >= 1.0:
        return 8.0
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    plow, phigh = 0.02425, 1 - 0.02425
    if p < plow:
        q = math.sqrt(-2 * math.log(p))
        x = (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / \
            ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1)
    elif p > phigh:
        q = math.sqrt(-2 * math.log(1 - p))
        x = -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / \
            ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1)
    else:
        q = p - 0.5
        r = q * q
        x = (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / \
            (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1)
    # 一步 Halley 修正
    e = 0.5 * math.erfc(-x / math.sqrt(2)) - p
    u = e * math.sqrt(2 * math.pi) * math.exp(x * x / 2)
    return x - u / (1 + x * u / 2)
