# -*- coding: utf-8 -*-
"""选股 alpha 判决：随机选股零假设检验（2026-10-24 甲方要求，10-25 深挖）。

【为什么需要它】
    甲方原话（2026-10-25）：
        「新方向在熊市 +14.5、牛市 −11.5 的超额，本质是它在熊市暴露低、在牛市暴露也低。
          一个逆向/轻仓的策略，熊市必然跑赢满仓指数、牛市必然跑输 ——
          这是暴露管理（防守），不是选股能力。」

    这个质疑**问对了问题，但预设了一个可以被数据否掉的前提**：组合在熊市段是不是
    真的低暴露。单看「组合 vs 基准」永远分不清 alpha 和 beta（两者都表现为超额），
    所以本模块做的是**同池随机选股对照**：
        · 同一个池、同一个信号日、同样的每日入选数、同样的 T+1 开盘进场、
          同样的持有期、同样的 0.202% 成本、同样的组合构造（build_portfolio_daily）；
        · 唯一变量 = **选了哪几只票**（因子排序 vs 随机抽样）。
    ⇒ 两组的仓位路径 w_t 完全一致，差异**只可能**来自选股。

【三层证据，各管一件事】
    T1 逐信号日配对（**完全不含仓位**）：每个信号日「真实组当日入选票的净收益均值」
        减「随机组同日的净收益均值」，逐日配对求差。
        零分布 = **随机A − 随机B**（两组随机互相比，中心为 0）——
        ★ 不能用「真实 − 随机k」当零分布：真实组是单一固定实现，
          它不在随机分布里，拿它自己的数去比是循环论证（v1 的错，已修）。
    T2 组合层零分布：真实组合净值 vs 随机组合净值分布，看落在第几百分位。
    T3 暴露事实：平均仓位 / 满仓天数占比 / beta —— **直接回答甲方那个前提**。
    T4 beta 剥离：真实组合日收益对**随机组合**日收益做 OLS。
        这个 beta 是「相对同池随机组合的敏感度」—— 随机组合本身近似市场
        （等权随机 10 只 HS300），所以它近似等于真实组合的市场 beta，
        但它是**代理口径**，不能当市场 beta 用。
    T5 市场 beta：真实组合日收益对**同口径沪深300基准**日收益做 OLS
        （基准同样乘组合的 w_t ⇒ 资金占用节奏一致，beta 读起来就是
        "选出来的这一篮子票，相对市场有多敏感"）。这是回答甲方
        「这是不是低暴露防守型」最直接的一个数 —— 不依赖任何代理。

【关于 alpha_annualized 的单位（2026-10-25 修）】
    T1 的 delta 单位是「每 10 天持有期的净收益均值（百分点）」，
    折日 = delta/10，再年化 ×244 交易日 ⇒ **仍是百分点**。
    v1 误乘 100（把百分点当比例再放大），算出 −886% 这种明显离谱的数。
    字段名带 _pp 后缀，别再当比例用。

【三条必须自证的纪律（否则结论无效）】
    ① 复刻保真度：真实组复刻的组合总收益必须与**落库官方值**一致（差 < 1e-6）——
       复刻失真 ⇒ 对照组比的不是"选哪只票"，而是"复刻得像不像"。
    ② 仓位路径核对：两组 w_t 序列必须逐日一致（或差异天数与影响量级需可解释）。
    ③ 抽样空间必须先滤掉持有期不足的票，否则抽中的票会被丢弃 ⇒ 两组在仓票数不同。

【为什么这个检验用离线合成数据也能自检】
    本模块把检验内核拆成纯函数（compare_daily_means / compare_portfolio_totals /
    exposure_facts / ols_alpha_beta），输入是"逐日收益均值序列 / 组合收益序列 /
    仓位序列"，与行情源无关 ⇒ 自检可用合成序列直接验判读逻辑（见 verify_pool_backtest.py）。
"""
from __future__ import annotations

import math
import random
import statistics
from typing import Dict, List, Optional, Sequence, Tuple

# 检验规模默认值（自检用更小；正式跑用默认值）
DEFAULT_RANDOM_ROUNDS = 100
DEFAULT_SEED = 20261025

# 仓位路径一致性容忍：w_t 逐日完全一致最好；
# 若因停牌 K 线缺口导致 holding_count 在 99/100/101 之间波动，
# 两组 w_t 最多差 0.01/天，允许的差异影响上限 = 差异天数 × 0.01 × |日收益|max
WEIGHT_TOLERANCE = 1e-9


# ---------------------------------------------------------------------------
# 纯函数内核（离线可测）
# ---------------------------------------------------------------------------
def compare_daily_means(real_day_means: Sequence[float],
                        rand_day_means: Sequence[Sequence[float]],
                        ) -> Dict:
    """T1：真实组逐日均值 vs 随机组逐日均值的零分布（随机A − 随机B）。

    real_day_means: 真实组每个信号日的收益均值序列（长度 n）
    rand_day_means: 每次随机跑次的**逐日**均值序列（长度 n），共 m 组

    返回 delta（真实 − 随机均值）、zero_sd（随机A−随机B 零分布标准差）、
    zero_ratio（delta 相当于几个标准差）、t 值。
    """
    n = len(real_day_means)
    if n == 0 or not rand_day_means:
        return {"ok": False, "reason": "样本不足"}
    rand_means = [sum(r) / len(r) for r in rand_day_means if r]
    if not rand_means:
        return {"ok": False, "reason": "随机组为空"}
    rand_avg = sum(rand_means) / len(rand_means)
    real_avg = sum(real_day_means) / n
    delta = real_avg - rand_avg

    # 零分布：随机A − 随机B 的逐日均值差（中心 0）
    zero_diffs = []
    if len(rand_day_means) >= 2:
        for i in range(0, len(rand_day_means) - 1, 2):
            a = rand_day_means[i]
            b = rand_day_means[i + 1]
            if len(a) == len(b) and a:
                zero_diffs.append(sum(x - y for x, y in zip(a, b)) / len(a))
    zero_sd = statistics.pstdev(zero_diffs) if len(zero_diffs) >= 2 else 0.0

    # 配对 t：真实组逐日均值 vs 随机组**单次**实现的逐日差
    if rand_day_means:
        base = rand_day_means[0]
        diffs = [real_day_means[k] - base[k] for k in range(n) if k < len(base)]
        sd = statistics.pstdev(diffs) if len(diffs) > 1 else 0.0
        t_val = (delta / (sd / math.sqrt(len(diffs)))) if sd and diffs else 0.0
    else:
        sd, t_val = 0.0, 0.0

    return {
        "ok": True,
        "n_days": n,
        "real_day_mean": real_avg,
        "random_day_mean": rand_avg,
        "delta": delta,
        "zero_sd": zero_sd,
        "zero_ratio": (delta / zero_sd) if zero_sd else 0.0,
        "paired_t": t_val,
        "paired_sd": sd,
        "n_zero_pairs": len(zero_diffs),
    }


def compare_portfolio_totals(real_total: float,
                             rand_totals: Sequence[float]) -> Dict:
    """T2：真实组合总收益在随机组合零分布里的百分位。"""
    if not rand_totals:
        return {"ok": False, "reason": "随机组为空"}
    arr = sorted(float(x) for x in rand_totals)
    n = len(arr)
    le = sum(1 for x in arr if x <= real_total)
    return {
        "ok": True,
        "n_rounds": n,
        "real_total": real_total,
        "random_mean": sum(arr) / n,
        "random_median": arr[n // 2],
        "random_p05": arr[int(0.05 * n)],
        "random_p95": arr[int(0.95 * n)],
        "percentile": 100.0 * le / n,
        "advantage": real_total - sum(arr) / n,
    }


def exposure_facts(weights: Sequence[float],
                   holding_counts: Optional[Sequence[int]] = None) -> Dict:
    """T3：暴露事实 —— 直接回答甲方「熊市暴露低」这个前提。

    avg_weight：平均仓位
    full_ratio：满仓（w ≥ 0.999）天数占比
    verdict：低暴露 / 基本满仓（据实说，不预设结论）
    """
    if not weights:
        return {"ok": False, "reason": "无仓位序列"}
    ws = [float(w) for w in weights]
    avg = sum(ws) / len(ws)
    full = sum(1 for w in ws if w >= 0.999)
    out = {
        "ok": True,
        "n_days": len(ws),
        "avg_weight": avg,
        "full_days": full,
        "full_ratio": full / len(ws),
        "min_weight": min(ws),
        "max_weight": max(ws),
        "verdict": "基本满仓" if avg >= 0.85 else ("部分暴露" if avg >= 0.5 else "低暴露"),
    }
    if holding_counts:
        out["holding_min"] = min(holding_counts)
        out["holding_max"] = max(holding_counts)
    return out


def ols_alpha_beta(y: Sequence[float], x: Sequence[float]) -> Dict:
    """T4：y = a + b·x 的截距（alpha）、beta、R²、截距 t 值。"""
    n = len(y)
    if n != len(x) or n < 4:
        return {"ok": False, "reason": "样本不足"}
    mx = sum(x) / n
    my = sum(y) / n
    sxx = sum((v - mx) ** 2 for v in x)
    if sxx == 0:
        return {"ok": False, "reason": "x 无方差"}
    sxy = sum((x[k] - mx) * (y[k] - my) for k in range(n))
    b = sxy / sxx
    a = my - b * mx
    resid = [y[k] - (a + b * x[k]) for k in range(n)]
    sse = sum(r * r for r in resid)
    sst = sum((v - my) ** 2 for v in y)
    dof = n - 2
    var_a = (sse / dof) * (1.0 / n + mx * mx / sxx) if dof > 0 else 0.0
    se_a = math.sqrt(var_a) if var_a > 0 else 0.0
    return {
        "ok": True,
        "alpha": a,
        "alpha_t": (a / se_a) if se_a else 0.0,
        "beta": b,
        "r2": (1 - sse / sst) if sst else 0.0,
        "n": n,
    }


def weight_path_diff(real_weights: Sequence[float],
                     rand_weights: Sequence[float]) -> Dict:
    """仓位路径核对：两组 w_t 逐日是否一致；差异天数与影响上限。"""
    n = min(len(real_weights), len(rand_weights))
    diffs = [(k, float(real_weights[k]), float(rand_weights[k]))
             for k in range(n) if abs(float(real_weights[k]) - float(rand_weights[k])) > WEIGHT_TOLERANCE]
    max_gap = max((abs(a - b) for _, a, b in diffs), default=0.0)
    return {
        "identical": len(diffs) == 0 and len(real_weights) == len(rand_weights),
        "n_days": n,
        "diff_days": len(diffs),
        "max_weight_gap": max_gap,
        "samples": diffs[:5],
    }


def merge_verdicts(old: Optional[Sequence[Dict]], new: Sequence[Dict]) -> List[Dict]:
    """合并判决书段落：按 (direction, start, end) 去重，同键新覆盖旧。

    为什么不能直接覆盖整个文件：一次跑通常只覆盖一个区间
    （holdout 段 / design 段 / 单方向），直接覆盖会把上一段的判决抹掉
    —— 出现过「跑完 design 段，holdout 段的判决不见了」。

    返回新列表（保持既有段落顺序，新段落追加在后）。
    """
    out: List[Dict] = []
    idx: Dict[Tuple[str, str, str], int] = {}
    for v in list(old or []) + list(new or []):
        if not v:
            continue
        k = (str(v.get("direction") or ""), str(v.get("start") or ""),
             str(v.get("end") or ""))
        if k in idx:
            out[idx[k]] = v
        else:
            idx[k] = len(out)
            out.append(v)
    return out


def exposure_verdict_line(t3: Dict, market_beta: Optional[float],
                          effective_beta_gap: Optional[float] = None) -> str:
    """暴露定性一句话：仓位事实 + 市场 beta + 与随机组的有效 beta 差。"""
    base = (t3 or {}).get("verdict") or "-"
    parts = [base]
    if market_beta is not None:
        try:
            parts.append("市场beta %.3f" % float(market_beta))
        except (TypeError, ValueError):
            pass
    if effective_beta_gap is not None:
        try:
            g = float(effective_beta_gap)
            parts.append("vs随机组有效beta %+.3f（%s）"
                         % (g, "更抗跌" if g < -0.02 else
                            ("相当" if abs(g) <= 0.02 else "更激进")))
        except (TypeError, ValueError):
            pass
    return " · ".join(parts)


# ---------------------------------------------------------------------------
# 组合层判定（把三层证据合成为一句话结论）
# ---------------------------------------------------------------------------
def judge(t1: Dict, t2: Dict, t3: Dict, t4: Optional[Dict] = None,
          market_beta: Optional[float] = None,
          effective_beta_gap: Optional[float] = None) -> Dict:
    """把三层证据合成为定性结论。

    判读原则（先定死，避免看到结果再挑说法）：
      · alpha 显著为正 = T1 的 zero_ratio ≥ 2 **且** T2 百分位 ≥ 90
      · alpha 显著为负 = T1 的 zero_ratio ≤ −2 **且** T2 百分位 ≤ 10
      · 否则 = 无可辨别的选股优势
      · 暴露判定独立于 alpha：t3.verdict 说仓位事实，
        不因为 alpha 为正就说它是「防守」—— 防守看的是仓位/beta，不是超额。

    ★ market_beta（可选）：真实组合对**同口径市场基准**的 beta。
      它比 t4 的 beta（对随机组合的代理）更直接回答"是不是防守型"。
      有它就用它判 is_defensive_beta，没有就退回 t4 的 beta。

    ★ effective_beta_gap（可选，最关键）：真实组与随机组的**有效市场 beta 之差**
      （负 = 真实组选出来的票比随机组更抗跌 ⇒ 赢在防守）。
      这个数**优先于**单看 beta 的绝对值 ——
      因为"beta < 1"只说明它比大盘温和，"beta 比随机组低"才说明它比
      「同样满仓、瞎选」更抗跌。只有两者合起来才回答得了甲方那个问题。
    """
    out = {"alpha_verdict": "不可判定", "exposure_verdict": t3.get("verdict", "-")}
    if not t1.get("ok") or not t2.get("ok"):
        out["alpha_verdict"] = "样本不足"
        return out
    zr = t1.get("zero_ratio", 0.0)
    pct = t2.get("percentile", 50.0)
    if zr >= 2.0 and pct >= 90.0:
        out["alpha_verdict"] = "选股 alpha 显著为正"
    elif zr <= -2.0 and pct <= 10.0:
        out["alpha_verdict"] = "选股 alpha 显著为负"
    else:
        out["alpha_verdict"] = "无可辨别的选股优势"
    out["zero_ratio"] = zr
    out["percentile"] = pct
    # 单位：delta 是「每 10 天持有期的净收益均值（百分点）」⇒ 折日再年化，
    # 得到的仍是百分点。v1 误乘 100 ⇒ 出现 −886% 这种离谱数，已修。
    out["alpha_annualized_pp"] = t1.get("delta", 0.0) / 10.0 * 244.0
    if t4 and t4.get("ok"):
        # 键名兼容：判据里用 beta/alpha，CLI 汇总里用 beta_mean/alpha_mean
        b4 = t4.get("beta", t4.get("beta_mean"))
        a4 = t4.get("alpha", t4.get("alpha_mean"))
        if b4 is not None:
            out["beta_vs_random"] = b4
        if a4 is not None:
            out["alpha_daily"] = a4
    if market_beta is not None:
        try:
            out["market_beta"] = float(market_beta)
        except (TypeError, ValueError):
            pass
    if effective_beta_gap is not None:
        try:
            out["effective_beta_gap"] = float(effective_beta_gap)
        except (TypeError, ValueError):
            pass
        # ★ 防守与否的最终判据：不是"beta 绝对值 < 1"，
        #   而是"比同样满仓瞎选的随机组更抗跌吗"。
        gap = out["effective_beta_gap"]
        out["is_defensive_beta"] = gap < -0.02
        out["defense_reason"] = (
            "真实组有效 beta 比随机组低 %.3f ⇒ 选股本身在降低市场暴露（防守型）"
            % abs(gap) if gap < -0.02 else
            "真实组有效 beta 不低于随机组（差 %+.3f）⇒ 赢在选股，不在少暴露"
            % gap)
    else:
        beta_for_defense = out.get("market_beta")
        if beta_for_defense is None:
            beta_for_defense = out.get("beta_vs_random")
        if beta_for_defense is not None:
            out["beta"] = beta_for_defense
            out["is_defensive_beta"] = float(beta_for_defense) < 0.95
    out["exposure_verdict"] = exposure_verdict_line(
        t3, out.get("market_beta"), out.get("effective_beta_gap"))
    return out
