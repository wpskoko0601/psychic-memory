# -*- coding: utf-8 -*-
"""稳健因子合成（robust-combine-0.1.0，2026-10-25 甲方第三步）。

【甲方原话】
「第三步：组合方式从"加权打分"换成"少因子、稳健组合」
「别学现在 techCompositeIC 那样 13 条规则手搓符号。做法：
  • 只留 3–5 个互相低相关、且各自中性化后 IC 稳定的因子；
  • 等权或 IC 加权、名次合成；
  • 关掉 regime-flip（已经关了，别再开）；
  • 换手和成本写进目标函数（你现在 0.202% 成本已并线，就用它）。」

【与现有打分链路的差别】
现有：引擎 4 因子**加权打分**（factor_lib 的 weight 硬编码）→ 排名取 top_n
      → 等权持有。问题：① 权重是手拍的；② 因子之间可能高度相关（重复计权）；
      ③ 没有换手/成本进目标。
本模块：**名次合成**（每个因子先转成名次分，再等权/IC 加权求和），
并把**换手率**与**成本**作为显式指标算出来。

【合成口径（写死）】
1. **名次合成，不是 z-score 合成**。
   理由：z-score 对极端值敏感（一个异常值能把整个横截面的分拉开），
   名次对异常值免疫（最多影响自己那一档）。甲方点名"名次合成"。
2. **每个因子先转成「方向统一后的名次分」**：名次 0（最好）~ 1（最差），
   因子方向（higher_is_better）在这一步一次性处理掉。
3. **等权或 IC 加权**：
   · 等权：各因子权重相同（最稳，无参数 ⇒ 无过拟合空间）—— **默认**。
   · IC 加权：权重 ∝ max(0, 中性化后 IC 均值)，再归一化。
     IC ≤ 0 的因子权重给 0（负 IC 因子不该拿正权重）。
4. **相关性门槛**：合成前必须检查因子两两相关。|r| > max_corr 的组合
   **拒绝合成**并报出来（甲方："互相低相关"）。低相关约束是**硬闸**，不是提示。
5. **换手与成本进目标**：
   · turnover = 相邻两期持仓的 |Δ权重| 之和的一半（标准口径）。
   · cost_drag = turnover × round_trip_cost。
   · 目标函数 = 毛收益 − cost_drag（成本是净掉的部分，不是"扣完了再报"）。
6. **regime-flip 恒关**：本模块不接受任何方向翻转参数，
   方向只由因子的 higher_is_better 决定（甲方："已经关了，别再开"）。

【纯 math 纪律】
不取数、不落库、不联网 —— 全部可离线复算。
"""
from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

__all__ = [
    "ROBUST_COMBINE_VERSION",
    "MAX_PAIRWISE_CORR",
    "MIN_FACTORS",
    "MAX_FACTORS",
    "to_rank_scores",
    "combine",
    "pairwise_correlation",
    "check_low_correlation",
    "turnover",
    "evaluate_combo",
]

ROBUST_COMBINE_VERSION = "robust-combine-0.1.0"

# 低相关硬闸：|r| 超过这个值 ⇒ 该对因子不许同时进合成
MAX_PAIRWISE_CORR = 0.6
MIN_FACTORS = 3
MAX_FACTORS = 5


# ------------------------------------------------------------ 名次分（纯 math） --
def to_rank_scores(values: Dict[str, Optional[float]],
                   higher_is_better: bool = True) -> Dict[str, Optional[float]]:
    """因子值 → 名次分（0=最好，1=最差）。

    · 并列取平均名次（与 ic_metrics.average_ranks 同语义）。
    · higher_is_better=False 时**先翻转方向**（值小的反而名次靠前），
      这样下游合成不用再管方向。
    · None 值不进排名，原样保留 None（不当 0 —— 0 会被当成"最差"）。
    """
    codes = [c for c, v in values.items() if v is not None]
    if not codes:
        return {c: None for c in values}
    n = len(codes)
    # 排序键：方向统一后「越大越好」⇒ 降序排
    ordered = sorted(codes, key=lambda c: (-float(values[c]) if higher_is_better
                                           else float(values[c])))
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        vi = values[ordered[i]]
        while j + 1 < n and values[ordered[j + 1]] == vi:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[k] = avg
        i = j + 1
    out: Dict[str, Optional[float]] = {}
    score_of: Dict[str, float] = {}
    for idx, c in enumerate(ordered):
        score_of[c] = (ranks[idx] - 1.0) / max(1, n - 1)   # 0..1，越小越好
    for c, v in values.items():
        out[c] = score_of.get(c) if v is not None else None
    return out


def pairwise_correlation(a: Sequence[float], b: Sequence[float]) -> Optional[float]:
    """Pearson 相关（两组等长）。样本 < 10 或任一方零方差 ⇒ None。"""
    n = min(len(a), len(b))
    if n < 10:
        return None
    a, b = list(a[:n]), list(b[:n])
    ma, mb = sum(a) / n, sum(b) / n
    sab = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    saa = sum((x - ma) ** 2 for x in a)
    sbb = sum((y - mb) ** 2 for y in b)
    if saa <= 0 or sbb <= 0:
        return None
    return sab / math.sqrt(saa * sbb)


def check_low_correlation(pooled: Dict[str, Sequence[float]],
                          names: Sequence[str],
                          max_corr: float = MAX_PAIRWISE_CORR) -> Dict:
    """检查因子两两相关 ⇒ 是否满足"互相低相关"。

    返回 {ok, violations:[{a,b,r}], max_abs_r, matrix}。
    ★ violations 是**硬闸**：有违反就不许合成（返回 ok=False）。
    """
    matrix: Dict[str, Dict[str, Optional[float]]] = {}
    violations = []
    worst = 0.0
    for i, na in enumerate(names):
        matrix[na] = {}
        for nb in names[:i + 1]:
            r = pairwise_correlation(pooled.get(na) or [], pooled.get(nb) or [])
            matrix[na][nb] = r
            matrix[nb][na] = r
            if r is None:
                continue
            if na == nb:
                continue          # ★ 对角线 r=1 不算「最差相关」
            worst = max(worst, abs(r))
            if abs(r) > max_corr:
                violations.append({"a": na, "b": nb, "r": round(r, 4)})
    return {
        "ok": not violations,
        "violations": violations,
        "max_abs_r": round(worst, 4),
        "threshold": max_corr,
        "matrix": matrix,
    }


# ------------------------------------------------------------ 合成（纯 math） --
def combine(rank_scores: Dict[str, Dict[str, Optional[float]]],
            weights: Optional[Dict[str, float]] = None,
            min_codes: Optional[int] = None) -> Tuple[Dict[str, Optional[float]], Dict]:
    """多因子名次合成：score(code) = Σ w_f × rank_score_f(code)。

    rank_scores: factor_name → {code: rank_score}
    weights: factor_name → 权重；None ⇒ 等权。
    min_codes: 某只票至少要有这么多个因子的分才进合成（缺因子的票不许进，
               否则它的分会被"因子少"系统性拉偏）。
      ★ None ⇒ **自适应 = 因子个数**（要求所有因子都有分）。
        旧默认写死 10，是按「13 个因子」的用法定的 ⇒ 3~5 个因子时
        全部票都会被丢掉（cnt < min_codes）⇒ 组合结果为空。
        因子数 n 时，要求 n 个分 = 该票在所有因子上都有值（正确口径）。
    返回 (合成分, meta)。
    """
    names = list(rank_scores.keys())
    if not names:
        return {}, {"n_factors": 0, "ok": False, "reason": "无因子"}
    if min_codes is None:
        min_codes = len(names)
    min_codes = int(min_codes)
    if weights is None:
        w = {n: 1.0 for n in names}
    else:
        w = {n: float(weights.get(n, 0.0)) for n in names}
    tot_w = sum(w.values())
    if tot_w <= 0:
        return {}, {"n_factors": len(names), "ok": False,
                    "reason": "权重全为 0（可能全是负 IC 因子）"}

    codes = set()
    for m in rank_scores.values():
        codes |= {c for c, v in m.items() if v is not None}
    out: Dict[str, Optional[float]] = {}
    used = 0
    dropped = 0
    for c in codes:
        num = 0.0
        den = 0.0
        cnt = 0
        for n in names:
            v = rank_scores[n].get(c)
            if v is None:
                continue
            cnt += 1
            num += w[n] * float(v)
            den += w[n]
        if cnt < min_codes or den <= 0:
            dropped += 1
            continue
        out[c] = num / den
        used += 1
    return out, {
        "n_factors": len(names),
        "weights": {n: round(w[n], 6) for n in names},
        "weight_sum": round(tot_w, 6),
        "n_codes": used,
        "dropped_codes": dropped,
        "min_codes": min_codes,
        "ok": True,
    }


def ic_weights(ic_means: Dict[str, Optional[float]]) -> Dict[str, float]:
    """IC 加权：w ∝ max(0, IC均值)，再归一化。IC ≤ 0 ⇒ 权重 0。

    ★ **调用前必须先把方向对齐**：若某因子的实测 IC 为负而合成时已按
      「值越小越好」翻转，则它的 IC 应当先取绝对值再传进来
      （否则负 IC 因子会被踢出组合，而它恰恰可能是好因子）。
      对齐口径由调用方负责（见 scripts/alpha_combine.py）。
    """
    raw = {k: max(0.0, float(v)) for k, v in ic_means.items() if v is not None}
    tot = sum(raw.values())
    if tot <= 0:
        return {k: 0.0 for k in raw}
    return {k: v / tot for k, v in raw.items()}


# ------------------------------------------------------------ 换手成本（纯 math） --
def turnover(holdings: Sequence[Dict[str, float]]) -> float:
    """换手率：相邻两期持仓权重变化绝对值之和的一半。

    holdings: [{code: weight}, ...]，按期顺序。每期权重和应为 1（满仓）或 <1（半仓）。
    口径：turnover_t = 0.5 × Σ_c |w_c,t − w_c,t−1|；
          区间总换手 = 各期换手之和。
    """
    if len(holdings) < 2:
        return 0.0
    tot = 0.0
    for i in range(1, len(holdings)):
        prev, cur = holdings[i - 1], holdings[i]
        keys = set(prev) | set(cur)
        tot += 0.5 * sum(abs(float(cur.get(k, 0.0)) - float(prev.get(k, 0.0)))
                         for k in keys)
    return tot


def evaluate_combo(scores_by_day: Dict[str, Dict[str, Optional[float]]],
                   forward_by_day: Dict[str, Dict[str, float]],
                   weights_by_day: Optional[Dict[str, Dict[str, float]]] = None,
                   top_n: int = 10,
                   round_trip_cost: float = 0.0,
                   ic_means: Optional[Dict[str, Optional[float]]] = None,
                   mode: str = "equal",
                   rebalance_every: int = 1) -> Dict:
    """组合层评估：毛收益 − 换手成本 ⇒ 净收益；并报换手率。

    scores_by_day: day → {code: composite_score}（越小越靠前，同 rank_scores）
    forward_by_day: day → {code: forward_return}
    weights_by_day: day → {code: weight}（若给定，用它算换手与收益；
                    否则按 top_n 等权构造）
    mode: "equal" | "ic" —— IC 加权模式下用 ic_means 定因子权重再合成。

    ★★ **rebalance_every（调仓间隔）——这是量纲正确性的关键**：
      forward_by_day 的每个值是「未来 H 日收益」（H = 标签周期，本仓 H=5）。
      若**每天都**取一个 top_n 并把它当成"当日收益"，同一笔 5 日收益会被
      连续计 5 次 ⇒ 日均收益虚高约 5 倍（本仓实测年化 210%，不可能）。
      ⇒ rebalance_every = H ⇒ 每 H 个交易日调仓一次，每个持仓期的收益
        只计一次。换手率也随之变成真实口径（每 H 天调一次）。
      ★ rebalance_every=1 只在"标签周期=1 日"时才正确。
    """
    days = sorted(scores_by_day.keys())
    rebalance_every = max(1, int(rebalance_every))
    holdings: List[Dict[str, float]] = []
    gross_rets: List[float] = []
    per_day = []
    picked_days: List[str] = []
    for idx, d in enumerate(days):
        # 只在调仓日动手（其余日沿用上一期持仓，不再重复计收益）
        if idx % rebalance_every != 0:
            continue
        sc = scores_by_day.get(d) or {}
        fwd = forward_by_day.get(d) or {}
        common = [(sc[c], fwd[c]) for c in sc
                  if c in fwd and sc[c] is not None and fwd[c] is not None]
        if len(common) < top_n:
            continue
        common.sort(key=lambda kv: kv[0])
        pick = common[:top_n]
        w = 1.0 / float(top_n)
        r = sum(fwd_ret for _score, fwd_ret in pick) * w
        h = {code: w for code, _fwd_ret in pick}
        holdings.append(h)
        gross_rets.append(r)
        picked_days.append(d)
        per_day.append({"day": d, "gross": r, "n": len(pick)})

    if not per_day:
        return {"ok": False, "reason": "无有效交易日", "n_days": 0}

    tv = turnover(holdings)
    n = len(gross_rets)
    mean_gross = sum(gross_rets) / n
    # 成本：每期调仓付一次往返成本。
    # ★ **量纲**：cost_drag_total 是**区间总额**（= 区间换手 × 往返成本），
    #   不能直接减到「日均收益」上（那是量纲错误，会把日均打飞）。
    #   日均成本拖累 = 区间总额 / 交易日数。
    cost_drag_total = tv * round_trip_cost
    cost_drag_per_day = (cost_drag_total / n) if n else 0.0
    mean_net = mean_gross - cost_drag_per_day

    var = sum((x - mean_gross) ** 2 for x in gross_rets) / (n - 1) if n > 1 else 0.0
    sd = math.sqrt(var)
    ann_vol = sd * math.sqrt(244) if sd > 0 else 0.0
    # ★ 年化：mean_gross 是**每个持仓期**（H 日）的平均收益
    #   ⇒ 年化 = 日均 ÷ H × 244（不是直接 × 244）
    periods_per_year = 244.0 / float(rebalance_every)
    ann_ret = mean_gross * periods_per_year
    ann_ret_net = mean_net * periods_per_year
    sharpe = (ann_ret / ann_vol) if ann_vol > 0 else None
    sharpe_net = (ann_ret_net / ann_vol) if ann_vol > 0 else None

    return {
        "ok": True,
        "n_days": n,
        "n_periods": n,
        "rebalance_every": rebalance_every,
        "periods_per_year": periods_per_year,
        "mode": mode,
        "top_n": top_n,
        "mean_gross_daily": mean_gross,
        "mean_net_daily": mean_net,
        "cost_drag_per_day": cost_drag_per_day,
        "annual_gross": ann_ret,
        "annual_net": ann_ret_net,
        "annual_vol": ann_vol,
        "turnover_total": tv,
        "turnover_daily": (tv / n) if n else 0.0,
        "turnover_annual": tv * (244.0 / n) if n else 0.0,
        "cost_drag_total": cost_drag_total,
        "round_trip_cost": round_trip_cost,
        "sharpe_gross": sharpe,
        "sharpe_net": sharpe_net,
        "per_day": per_day[:5],
    }
