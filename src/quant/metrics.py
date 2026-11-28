# -*- coding: utf-8 -*-
"""统一指标模块（metrics-0.1.0）· 九项业绩指标，**全部纯函数**。

为什么单独有这一层
------------------
回测层（signals）与纸上模拟层（simulation）需要的是同一套指标。以前各算各的
（回测只有逐笔胜率/平均收益，模拟只有总收益/最大回撤），同一个词在两处口径不同，
对不上账。本模块把九项指标收在一处：**只做纯计算 —— 不读库、不写库、不联网、
不看时间、不用全局状态**。谁要用谁调用，相同输入永远得到相同输出。

输入约定（调用方必须按这个构造序列）
-----------------------------------
    daily_returns ：当日策略收益 R_t 的序列，**长度 = 交易日数 + 1**。
                    第 0 位是「起点」（没有前收，所以必须是 NaN）；第 1..N 位
                    是各交易日的日收益。
    weights       ：当日生效仓位 w_t 的序列，**与 daily_returns 等长、逐位对齐**。
                    第 0 位是起点，**w_0 = 0**（空仓）。

    ※ 规格里写的是 pandas Series。本项目 requirements 的原则是「能少则少，
      只用标准库，不装也能跑」，所以这里用**普通 Python 序列**（list / tuple /
      任何可迭代）承载，语义完全一致且不引入依赖。np.ndarray 传进来同样能跑。

九项公式（规格编号 → 实现，逐条对照）
------------------------------------
  1. 权益曲线   E[0] = 1，E_t = E_{t-1} × (1 + R_t)
  2. 总收益     E[-1] / E[0] − 1
  3. 精确年化   (1 + 总收益) ^ (244 / N) − 1      ← **禁止线性近似**
  4. 最大回撤   max_t (1 − E_t / max_{s≤t} E_s)   ← **报告为正数**
  5. 夏普       mean(R) / std(R, ddof=1) × √244，RF = 0
  6. 胜率       #{R_t > 0} / N                    ← R_t == 0 **记负、不计胜**
  7. 总换手     Σ |w_t − w_{t-1}|（t ≥ 1，w_0 = 0）
  8. 年化换手   总换手 × 244 / N
  9. n_days     非 NaN 日收益数

  （N 一律指 n_days，即第 9 项。）
"""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Sequence, Tuple

METRICS_VERSION = "metrics-0.1.0"

# 一年按多少个交易日算。A 股惯例 244。
# ⚠️ 全项目这个数出现三处（本处、scripts/verify_metrics.py 的独立硬编码、
#    signals/factor_lib.py:25 的浮点版），是**刻意如此**：复核脚本刻意不复用
#    本常量，防「两处一起错」。三处用途见 docs/交付_指标模块与参数网格.md 第六节。
TRADING_DAYS_PER_YEAR = 244

NAN = float("nan")


# ---------------------------------------------------------------------------
# 内部工具（纯函数）
# ---------------------------------------------------------------------------
def _as_floats(values: Sequence) -> List[float]:
    """把任意序列规整成 float 列表；None / 非数 → NaN（不抛异常）。

    指标函数要能吃「从库里读出来的、夹杂 None 的一列数」，所以这里做兜底转换，
    让调用方不必先清洗。
    """
    out: List[float] = []
    for v in values or ():
        if v is None:
            out.append(NAN)
            continue
        try:
            out.append(float(v))
        except (TypeError, ValueError):
            out.append(NAN)
    return out


def _valid(values: Sequence[float]) -> List[float]:
    """去掉 NaN / ±inf 之后的有效值（夏普、胜率的分母口径）。"""
    return [v for v in values if not math.isnan(v) and not math.isinf(v)]


def _is_bad(v: float) -> bool:
    return math.isnan(v) or math.isinf(v)


# ---------------------------------------------------------------------------
# 1. 权益曲线
# ---------------------------------------------------------------------------
def equity_curve(daily_returns: Sequence) -> List[float]:
    """1. 权益曲线：E[0] = 1，E_t = E_{t-1} × (1 + R_t)。

    E[0] = 1 是**约定值**（起点），不是由 R_0 算出来的 —— R_0 本来就是 NaN。
    从 t = 1 起逐个复利；遇到 NaN 的那一根按「收益 0」处理（净值原地不动），
    这样曲线长度与输入一一对应，调用方不必自己对位置。
    """
    rets = _as_floats(daily_returns)
    if not rets:
        return []
    curve = [1.0]
    for t in range(1, len(rets)):
        r = rets[t]
        curve.append(curve[-1] if _is_bad(r) else curve[-1] * (1.0 + r))
    return curve


# ---------------------------------------------------------------------------
# 2. 总收益
# ---------------------------------------------------------------------------
def total_return(daily_returns: Sequence) -> float:
    """2. 总收益 = E[-1] / E[0] − 1。E[0] = 1，所以等价于 E[-1] − 1。

    空序列 → NaN（算不出来就说算不出来，不返回 0 假装没事）。
    """
    curve = equity_curve(daily_returns)
    if not curve:
        return NAN
    return curve[-1] / curve[0] - 1.0


# ---------------------------------------------------------------------------
# 3. 精确年化
# ---------------------------------------------------------------------------
def annualized_return(daily_returns: Sequence) -> float:
    """3. 精确年化 = (1 + 总收益) ^ (244 / N) − 1，N = n_days。

    ★ **必须用幂运算做几何外推**，不许写成 `总收益 × 244 / N` 那种线性近似 ——
      收益稍大时线性近似会明显高估（规格原文：「非线性近似禁止」）。

    边界：
      · N ≤ 0（没有有效日收益）→ NaN；
      · 1 + 总收益 ≤ 0（本金亏光）→ 返回 −1.0（全损；此时幂运算无实数意义，
        返回 −1 是「跌没了」的字面含义，比 NaN 更有信息量）。
    """
    n = n_days(daily_returns)
    if n <= 0:
        return NAN
    tr = total_return(daily_returns)
    if math.isnan(tr):
        return NAN
    base = 1.0 + tr
    if base <= 0.0:
        return -1.0
    return base ** (TRADING_DAYS_PER_YEAR / float(n)) - 1.0


# ---------------------------------------------------------------------------
# 4. 最大回撤
# ---------------------------------------------------------------------------
def max_drawdown(daily_returns: Sequence) -> float:
    """4. 最大回撤 = max_t (1 − E_t / max_{s≤t} E_s)，**报告为正数**。

    沿权益曲线维护历史峰值，逐点算「离峰值掉了多少」，取最深的一段。
    报告 0.05 表示「最深亏掉 5%」，不是 −5%。

    边界：曲线为空 → NaN；峰值 ≤ 0 → 0.0。
    """
    curve = equity_curve(daily_returns)
    if not curve:
        return NAN
    peak = curve[0]
    worst = 0.0
    for e in curve:
        if e > peak:
            peak = e
        if peak > 0.0:
            dd = 1.0 - e / peak
            if dd > worst:
                worst = dd
    return worst


# ---------------------------------------------------------------------------
# 5. 夏普
# ---------------------------------------------------------------------------
def sharpe_ratio(daily_returns: Sequence) -> float:
    """5. 夏普 = mean(R) / std(R, ddof=1) × √244，无风险利率 RF = 0。

    R 取**去掉 NaN 之后**的有效日收益。
    标准差用**样本标准差**（ddof = 1，分母 n−1），这是金融里的通行做法。

    边界 —— 返回 NaN，**不硬凑一个数**：
      · 有效样本 < 2：一个点算不出标准差；
      · std == 0：净值一条直线，分母为零。
    （「永远绿的检查」值得怀疑；一个为了好看而把无定义情形凑成 0 或 999 的
      指标更值得怀疑。算不出来就老实返回 NaN，落库就是 NULL。）
    """
    rets = _valid(_as_floats(daily_returns))
    n = len(rets)
    if n < 2:
        return NAN
    mean = sum(rets) / float(n)
    var = sum((r - mean) ** 2 for r in rets) / float(n - 1)
    std = math.sqrt(var)
    if std == 0.0:
        return NAN
    return mean / std * math.sqrt(TRADING_DAYS_PER_YEAR)


# ---------------------------------------------------------------------------
# 6. 胜率
# ---------------------------------------------------------------------------
def win_rate(daily_returns: Sequence) -> float:
    """6. 胜率 = #{R_t > 0} / N，N = n_days。

    ★ **R_t == 0 记负、不计胜**（规格明确）。判定用严格大于 0，不是 >= 0。

    边界：N == 0 → NaN。
    """
    rets = _valid(_as_floats(daily_returns))
    n = len(rets)
    if n == 0:
        return NAN
    return sum(1 for r in rets if r > 0) / float(n)


# ---------------------------------------------------------------------------
# 7. 总换手
# ---------------------------------------------------------------------------
def turnover_total(weights: Sequence) -> float:
    """7. 总换手 = Σ |w_t − w_{t-1}|，t ≥ 1，且 w_0 = 0。

    含义：这段区间里仓位一共「搬」了多少。满仓算 1 个单位。
    首根 w_0 = 0（起点空仓），所以第一个交易日的换手就是 |w_1 − 0| = |w_1|。

    实现按输入约定取 prev = w[0]（约定里它是 0）；w[0] 若意外不是 0，
    公式仍然是逐字的 Σ_{t≥1}|w_t − w_{t-1}|，不做额外归一。
    权重里的 NaN 按 0 处理（那天的仓位未知，当成不持有）。
    """
    w = _as_floats(weights)
    if not w:
        return 0.0
    prev = 0.0 if _is_bad(w[0]) else w[0]
    total = 0.0
    for t in range(1, len(w)):
        cur = 0.0 if _is_bad(w[t]) else w[t]
        total += abs(cur - prev)
        prev = cur
    return total


# ---------------------------------------------------------------------------
# 8. 年化换手
# ---------------------------------------------------------------------------
def turnover_annual(weights: Sequence, n_days: Optional[int] = None) -> float:
    """8. 年化换手 = 总换手 × 244 / N，N = n_days。

    n_days 不填时用 `len(weights) − 1`（w_0 是起点，不算一个交易日）。
    ★ compute_all() 会把**同一个 N** 显式传进来 —— 「年化收益 / 夏普 / 年化换手」
      三者必须共用同一个分母，各用各的 N 会让指标之间互相无法解释。

    边界：N ≤ 0 → NaN。
    """
    n = int(n_days) if n_days is not None else max(len(_as_floats(weights)) - 1, 0)
    if n <= 0:
        return NAN
    return turnover_total(weights) * TRADING_DAYS_PER_YEAR / float(n)


# ---------------------------------------------------------------------------
# 9. n_days
# ---------------------------------------------------------------------------
def n_days(daily_returns: Sequence) -> int:
    """9. n_days = 非 NaN 日收益数（所有「除以 N」的口径都用它）。"""
    return len(_valid(_as_floats(daily_returns)))


# ---------------------------------------------------------------------------
# 编排：一次算全（仍是纯函数）
# ---------------------------------------------------------------------------
def compute_all(daily_returns: Sequence, weights: Sequence) -> Dict[str, object]:
    """九项一次算全，返回字典。落库与自检共用这一份，避免口径漂移。

    返回键（equity 是序列，其余是标量）：
        equity / total_return / annual_return / max_drawdown / sharpe /
        win_rate_daily / turnover_total / turnover_annual / n_days

    ⚠️ 这里刻意叫 `win_rate_daily`（第 6 项），**不叫 win_rate**：回测层的
       `signal_backtest_run.win_rate` 是**逐笔**口径的胜率，两者同名会被
       随手取错。指标模块这边的胜率是「组合日收益 R_t > 0 的占比」，
       所以统一带 _daily 后缀；落库列名也照这个来。
    """
    n = n_days(daily_returns)
    return {
        "equity": equity_curve(daily_returns),
        "total_return": total_return(daily_returns),
        "annual_return": annualized_return(daily_returns),
        "max_drawdown": max_drawdown(daily_returns),
        "sharpe": sharpe_ratio(daily_returns),
        "win_rate_daily": win_rate(daily_returns),
        "turnover_total": turnover_total(weights),
        "turnover_annual": turnover_annual(weights, n),
        "n_days": n,
    }


# ---------------------------------------------------------------------------
# 适配：落库 / 上游取数用的小工具（纯函数）
# ---------------------------------------------------------------------------
def nan_to_none(value):
    """NaN / ±inf → None（落库存 NULL）。

    指标在数学上无定义时（N=0、样本<2、std=0）就落 NULL —— 存一个假数字比
    存 NULL 危险得多：假数字看着像结论，NULL 一看就知道「这格本来就没值」。
    """
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return f


def series_from_nav(total_values: Sequence,
                    position_values: Optional[Sequence] = None
                    ) -> Tuple[List[float], List[float]]:
    """把「每日总资产序列」转成 (daily_returns, weights)。

    total_values 的**第一个元素必须是起点**（初始资金、空仓），后面依次是各
    交易日收盘后的总资产。返回的两条序列与输入等长：

        daily_returns[0] = NaN                       （起点无前收）
        daily_returns[t] = total[t] / total[t-1] − 1
        weights[0]       = 0.0                       （起点空仓）
        weights[t]       = position[t] / total[t]    （未给持仓市值则全 0）

    这样两条序列与「第 0 位是起点」的输入约定天然对齐。
    """
    totals = _as_floats(total_values)
    poss = _as_floats(position_values) if position_values is not None else []
    rets: List[float] = []
    wts: List[float] = []
    for t, tv in enumerate(totals):
        if t == 0:
            rets.append(NAN)
        else:
            prev = totals[t - 1]
            rets.append(NAN if _is_bad(prev) or prev == 0.0 or _is_bad(tv)
                        else tv / prev - 1.0)
        if t == 0:
            wts.append(0.0)
        else:
            pv = poss[t] if t < len(poss) else 0.0
            wts.append(0.0 if _is_bad(tv) or tv == 0.0 or _is_bad(pv) else pv / tv)
    return rets, wts
