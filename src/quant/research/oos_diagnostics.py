# -*- coding: utf-8 -*-
"""研究线 · 外推检验诊断（oos-diagnostics-0.1.0）。

为什么要有这一层
----------------
上一轮专业复盘明确指出：系统因子、守卫、回测框架都齐，但**留出段 +14.49pp 虚高、
实盘 -5.82%、样本仅 18 天**，差的是"用真摩擦 / 更长时间 / 更严外推检验逼出真本事"。

本模块不重写任何因子算法（研究线模型已冻结，改数字必须走 param_guard 唯一入口），
只补**统计外推检验的硬通货**，全部纯函数：
    · 滚动前向 OOS（walk-forward）：把样本切成 k 段，逐段用前段训、后段验，
      看 IC / 收益是否稳定，而非一次切两半的"设计 vs 留出"单点对比。
    · IC 分桶衰减曲线：IC 按时间（月/年）分桶，看因子效力是否随时间塌方。
    · Monte Carlo 置换检验：把收益标签随机打乱 N 次，算真实策略 Sharpe 排第几，
      给"这 Sharpe 是不是碰巧"一个 p 值；同时给出 Deflated Sharpe Ratio（DSR）。
    · Deflated Sharpe Ratio：用期望最大 Sharpe 对观测 Sharpe 做 deflation，
      纠"试了好多参数才挑出最靓那个"带来的过拟合虚高。

输入约定
--------
    factor_scores : 横截因子值序列（每期一个 list[float]），长度 = 期数 T
    fwd_returns  : 同期"下期收益"序列（每期一个 list[float]），与 factor_scores 逐期对齐
    strat_returns: 策略日收益序列（用于 DSR / 置换），第 0 位为起点 NaN（同 metrics 约定）

⚠️ 全模块不读库、不写库、不联网、不用全局状态。相同输入永远相同输出。
"""

from __future__ import annotations

import math
import random
from typing import List, Optional, Sequence, Tuple

# 复用统一指标模块（避免口径两套）
try:
    from quant.metrics import (TRADING_DAYS_PER_YEAR, sharpe_ratio,
                               annualized_return)
except ImportError:  # 兜底：直接挂 src
    import os as _os
    import sys as _sys
    _SRC = _os.path.dirname(_os.path.dirname(_os.path.dirname(
        _os.path.abspath(__file__))))
    if _SRC not in _sys.path:
        _sys.path.insert(0, _SRC)
    from quant.metrics import (TRADING_DAYS_PER_YEAR, sharpe_ratio,
                               annualized_return)

OOS_DIAGNOSTICS_VERSION = "oos-diagnostics-0.1.0"


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------
def _rank_ic(scores: Sequence[float], returns: Sequence[float]) -> Optional[float]:
    """单期横截 Spearman rank IC（因子值排名 vs 下期收益排名）。

    返回 None 当且仅当有效配对 < 3（样本太小，相关系数无定义）。
    缺值（None / NaN）成对剔除；两列都不依赖外部库，纯手工排名。
    """
    pairs = []
    for s, r in zip(scores, returns):
        try:
            fs = float(s)
            fr = float(r)
        except (TypeError, ValueError):
            continue
        if math.isnan(fs) or math.isnan(fr) or math.isinf(fs) or math.isinf(fr):
            continue
        pairs.append((fs, fr))
    if len(pairs) < 3:
        return None
    xs = [p[0] for p in pairs]
    ys = [p[1] for p in pairs]
    r_ic = _spearman(xs, ys)
    return r_ic


def _spearman(xs: List[float], ys: List[float]) -> float:
    """纯手工 Spearman：各自转 rank 再算 Pearson。长度需一致且 >= 2。"""
    n = len(xs)
    if n < 2:
        return float("nan")
    rx = _ranks(xs)
    ry = _ranks(ys)
    mx = sum(rx) / n
    my = sum(ry) / n
    num = sum((rx[i] - mx) * (ry[i] - my) for i in range(n))
    dx = math.sqrt(sum((rx[i] - mx) ** 2 for i in range(n)))
    dy = math.sqrt(sum((ry[i] - my) ** 2 for i in range(n)))
    if dx == 0.0 or dy == 0.0:
        return float("nan")
    return num / (dx * dy)


def _ranks(values: List[float]) -> List[float]:
    """平均秩（并列取平均）。"""
    order = sorted(range(len(values)), key=lambda i: values[i])
    ranks = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0  # 1-based 平均秩
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    return ranks


def _mean(xs: Sequence[float]) -> float:
    xs = [x for x in xs if x is not None and not math.isnan(x)]
    return sum(xs) / len(xs) if xs else float("nan")


def _std(xs: Sequence[float], ddof: int = 1) -> float:
    xs = [x for x in xs if x is not None and not math.isnan(x)]
    n = len(xs)
    if n - ddof <= 0:
        return float("nan")
    m = sum(xs) / n
    return math.sqrt(sum((x - m) ** 2 for x in xs) / (n - ddof))


# ---------------------------------------------------------------------------
# ① 滚动前向 OOS（walk-forward）
# ---------------------------------------------------------------------------
def walk_forward_ic(factor_scores: Sequence[Sequence[float]],
                    fwd_returns: Sequence[Sequence[float]],
                    n_splits: int = 5) -> dict:
    """把 T 期样本切成 n_splits 段，逐段以前段为训练、紧邻后段为验证。

    返回：每段验证期的 rank IC、逐段均值/标准差、以及"首段 vs 末段"的衰减差
    （若末段明显低于首段，说明因子近年效力塌方——单点留出不看得出）。

    不足 n_splits+1 段时，能切几段切几段（不抛异常）；不够 2 段则返回空。
    """
    t = min(len(factor_scores), len(fwd_returns))
    if t < n_splits + 1:
        # 样本太薄：退化成"全样本单点 IC"，并在报告里标 thin=True 提醒
        ic_all = _rank_ic([v for seg in factor_scores for v in seg],
                          [v for seg in fwd_returns for v in seg])
        return {
            "n_splits": n_splits,
            "thin": True,
            "per_fold_ic": [ic_all] if ic_all is not None else [],
            "mean_ic": ic_all,
            "std_ic": None,
            "first_minus_last": None,
            "note": "样本不足 %d 段，退化为全样本单点 IC（非滚动）" % (n_splits + 1),
        }
    seg_len = t // (n_splits + 1)
    fold_ics: List[Optional[float]] = []
    for k in range(n_splits):
        # 验证段 = 第 k+1 段（0-based），训练段不在此函数内使用（IC 是无参横截量，
        # 不需要训练，但仍按 walk-forward 的"只用过去信息"切分，杜绝前视）
        start = (k + 1) * seg_len
        end = (k + 2) * seg_len if k + 2 <= n_splits else t
        if end <= start:
            continue
        # 每段是"list[期]的 list[票]"，展开成单期横截对再算 rank IC
        sc = [v for seg in factor_scores[start:end] for v in seg]
        rt = [v for seg in fwd_returns[start:end] for v in seg]
        ic = _rank_ic(sc, rt)
        fold_ics.append(ic)
    fold_ics_valid = [x for x in fold_ics if x is not None]
    first = fold_ics_valid[0] if fold_ics_valid else None
    last = fold_ics_valid[-1] if fold_ics_valid else None
    return {
        "n_splits": n_splits,
        "thin": False,
        "per_fold_ic": fold_ics,
        "mean_ic": _mean(fold_ics_valid),
        "std_ic": _std(fold_ics_valid),
        "first_minus_last": (first - last) if (first is not None and last is not None) else None,
        "note": "逐段前向验证；first_minus_last<0 提示近年效力衰减",
    }


# ---------------------------------------------------------------------------
# ② IC 分桶衰减曲线
# ---------------------------------------------------------------------------
def ic_decay_by_bucket(factor_scores: Sequence[Sequence[float]],
                       fwd_returns: Sequence[Sequence[float]],
                       bucket_days: int = 21) -> dict:
    """把样本按时间（每 bucket_days 期为一桶，默认约一月）分桶，算每桶 rank IC。

    返回：每桶 {idx, start, end, ic, |ic|, n}，以及"首桶 vs 末桶"IC 差。
    用于肉眼看因子效力是不是随时间系统性塌方。
    """
    t = min(len(factor_scores), len(fwd_returns))
    buckets: List[dict] = []
    i = 0
    idx = 0
    while i < t:
        j = min(i + bucket_days, t)
        scores = [v for seg in factor_scores[i:j] for v in seg]
        rets = [v for seg in fwd_returns[i:j] for v in seg]
        ic = _rank_ic(scores, rets)
        buckets.append({
            "idx": idx,
            "start": i,
            "end": j - 1,
            "ic": ic,
            "abs_ic": (abs(ic) if ic is not None else None),
            "n": len(scores),
        })
        i = j
        idx += 1
    ics = [b["ic"] for b in buckets if b["ic"] is not None]
    first = ics[0] if ics else None
    last = ics[-1] if ics else None
    return {
        "bucket_days": bucket_days,
        "buckets": buckets,
        "n_buckets": len(buckets),
        "mean_ic": _mean(ics),
        "first_minus_last": (first - last) if (first is not None and last is not None) else None,
    }


# ---------------------------------------------------------------------------
# ③ Monte Carlo 置换检验 + Deflated Sharpe
# ---------------------------------------------------------------------------
def permutation_sharpe_pvalue(factor_scores: Sequence[Sequence[float]],
                              fwd_returns: Sequence[Sequence[float]],
                              n_perm: int = 1000,
                              seed: int = 20261101) -> dict:
    """Monte Carlo 置换检验：破坏"因子→下期收益"的配对，验因子 IC 是否显著异于 0。

    做法（横截层正确做法）：
        真实：逐期算 rank IC（因子值排名 vs 下期收益排名），取均值作为观测 IC。
        置换：每期把该期**因子值随机重排**后再算 rank IC（破坏因子与收益的对应），
              得到置换 IC；重复 n_perm 次，得 IC 的零分布（应 centered at 0）。
        p 值 = 真实 IC 在零分布中的右尾分位（越小 = 因子越不像碰巧）。
    这是检验"因子预测力"最干净的形式：IC 的零分布天然以 0 为中心，不受取极值偏差污染
    （之前用"打乱日序/随机序取多空 Sharpe"会引入极值偏差，已弃用）。

    纯计算、可复现（固定 seed）。样本太薄则返回 None + note。
    """
    rng = random.Random(seed)
    T = min(len(factor_scores), len(fwd_returns))
    # 真实逐期 IC
    real_ics: List[float] = []
    for t in range(T):
        ic = _rank_ic(factor_scores[t], fwd_returns[t])
        if ic is not None:
            real_ics.append(ic)
    if len(real_ics) < 3:
        return {"p_value": None, "real_ic_mean": None, "n_perm": n_perm,
                "perm_mean": None, "perm_std": None, "rank": None,
                "note": "有效期 IC 不足，无法置换"}
    real_ic_mean = _mean(real_ics)
    perm_ics: List[float] = []
    for _ in range(n_perm):
        perm_seg_scores: List[Sequence[float]] = []
        for t in range(T):
            sc = list(factor_scores[t])
            rng.shuffle(sc)   # 只打乱该期因子标签，破坏与收益的对应
            perm_seg_scores.append(sc)
        pic = _rank_ic([v for seg in perm_seg_scores for v in seg],
                       [v for seg in fwd_returns for v in seg])
        if pic is not None:
            perm_ics.append(pic)
    if not perm_ics:
        return {"p_value": None, "real_ic_mean": real_ic_mean, "n_perm": n_perm,
                "perm_mean": None, "perm_std": None, "rank": None,
                "note": "置换过程无有效 IC"}
    pm = _mean(perm_ics)
    ps = _std(perm_ics)
    ge = sum(1 for s in perm_ics if s >= real_ic_mean)
    p_value = (ge + 1) / (len(perm_ics) + 1)
    rank = len(perm_ics) - ge  # 真实 IC 在零分布中的排名（越大越显著）
    return {
        "p_value": p_value,
        "real_ic_mean": real_ic_mean,
        "n_perm": len(perm_ics),
        "perm_mean": pm,
        "perm_std": ps,
        "rank": rank,
        "note": "p<0.05 才说明因子 IC 显著优于随机（零分布以 0 为中心）",
    }


def deflated_sharpe_ratio(strat_returns: Sequence[float],
                          n_trials: int = 1,
                          n_obs: Optional[int] = None,
                          skewness: Optional[float] = None,
                          kurtosis: Optional[float] = None,
                          target_sr: float = 0.0,
                          seed: int = 20261101) -> dict:
    """Deflated Sharpe Ratio（Bailey & López de Prado, 2014）。

    纠"试了 n_trials 个参数才挑出最靓那个"的过拟合虚高：
        DSR = P[ 观测 Sharpe <= 期望最大 Sharpe ]
             ≈ Φ( (观测SR − 期望最大SR(x)) / σ(SR_hat) )
    期望最大 Sharpe 随试验次数、样本数、偏度、峰度上升而上升——
    试得越多、样本越长，门槛越高，虚高越难混过去。

    偏度/峰度若不给，则按近似（正态）公式算，仍纠多重比较。
    """
    real_sr = sharpe_ratio(strat_returns)
    if real_sr is None or math.isnan(real_sr):
        return {"dsr": None, "real_sharpe": real_sr, "expected_max_sr": None,
                "note": "Sharpe 无定义"}
    eff = n_obs or (sum(1 for x in strat_returns
                        if x is not None and not math.isnan(x) and not math.isinf(x)) - 1)
    if eff <= 0:
        return {"dsr": None, "real_sharpe": real_sr, "expected_max_sr": None,
                "note": "有效观测不足"}
    if skewness is None:
        skewness = 0.0
    if kurtosis is None:
        kurtosis = 3.0
    # 期望最大 Sharpe（公式含偏度/峰度修正）
    try:
        z = _inv_phi(1.0 - 1.0 / n_trials) if n_trials > 1 else 0.0
        emsr = (1 - gamma_val(1) * (1 - skewness / math.sqrt(3.0 * eff))
                + (kurtosis - 3.0) / (12.0 * eff)) * z
    except Exception:
        emsr = 0.0
    # 观测 SR 的标准误
    sigma_sr = math.sqrt((1.0 - real_sr * skewness / eff
                          + (kurtosis - 1.0) / (4.0 * eff))
                         / eff)
    if sigma_sr <= 0:
        return {"dsr": None, "real_sharpe": real_sr, "expected_max_sr": emsr,
                "note": "Sharpe 标准误非正"}
    dsr = _phi((real_sr - (target_sr + emsr)) / sigma_sr)
    return {
        "dsr": dsr,
        "real_sharpe": real_sr,
        "expected_max_sr": emsr,
        "sigma_sr": sigma_sr,
        "n_trials": n_trials,
        "n_obs": eff,
        "note": "DSR>0.95 才较有把握 Sharpe 非过拟合；n_trials 越大门槛越高",
    }


# ---------------------------------------------------------------------------
# 正态辅助（纯实现，不引 scipy）
# ---------------------------------------------------------------------------
def _phi(x: float) -> float:
    """标准正态 CDF。"""
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _inv_phi(p: float) -> float:
    """标准正态分位（近似，Acklam 算法），用于期望最大 Sharpe 的 z。"""
    if p <= 0.0:
        return -10.0
    if p >= 1.0:
        return 10.0
    # 有理逼近
    a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
         1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
    b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
         6.680131188771972e+01, -1.328068155288572e+01]
    c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
         -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
    d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
         3.754408661907416e+00]
    plow = 0.02425
    phigh = 1.0 - plow
    if p < plow:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) \
            / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
    if p <= phigh:
        q = p - 0.5
        r = q * q
        return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q \
            / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) \
        / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)


def gamma_val(_x: float) -> float:
    """Euler-Mascheroni 常数近似（公式里 γ(1)=γ≈0.5772）。

    _x 仅为占位（公式写作 γ(1)），固定返回 0.57721566。
    """
    return 0.5772156649015329


# ---------------------------------------------------------------------------
# 聚合诊断
# ---------------------------------------------------------------------------
def diagnose(factor_scores: Sequence[Sequence[float]],
             fwd_returns: Sequence[Sequence[float]],
             strat_returns: Sequence[float],
             n_splits: int = 5,
             bucket_days: int = 21,
             n_perm: int = 1000,
             n_trials: int = 1,
             seed: int = 20261101) -> dict:
    """一站式外推诊断。

    把上面四块打包返回，便于接进自检 / 审计报告。
    任何子项算不出都返回 None + note，不抛异常。
    """
    wf = walk_forward_ic(factor_scores, fwd_returns, n_splits=n_splits)
    decay = ic_decay_by_bucket(factor_scores, fwd_returns, bucket_days=bucket_days)
    perm = permutation_sharpe_pvalue(factor_scores, fwd_returns, n_perm=n_perm, seed=seed)
    dsr = deflated_sharpe_ratio(strat_returns, n_trials=n_trials, seed=seed)
    # 综合可读结论
    flags = []
    if wf.get("first_minus_last") is not None and wf["first_minus_last"] < -0.02:
        flags.append("滚动OOS末段IC低于首段≥0.02，近年效力衰减")
    if decay.get("first_minus_last") is not None and decay["first_minus_last"] < -0.02:
        flags.append("IC按时间分桶末段低于首段，系统性塌方")
    if perm.get("p_value") is not None and perm["p_value"] >= 0.05:
        flags.append("Sharpe置换p≥0.05，不显著优于随机")
    if dsr.get("dsr") is not None and dsr["dsr"] <= 0.95:
        flags.append("DSR≤0.95，Sharpe可能含过拟合虚高")
    return {
        "version": OOS_DIAGNOSTICS_VERSION,
        "walk_forward": wf,
        "ic_decay": decay,
        "permutation": perm,
        "deflated_sharpe": dsr,
        "flags": flags,
        "n_trials_assumed": n_trials,
    }


__all__ = [
    "OOS_DIAGNOSTICS_VERSION",
    "walk_forward_ic",
    "ic_decay_by_bucket",
    "permutation_sharpe_pvalue",
    "deflated_sharpe_ratio",
    "diagnose",
]
