# -*- coding: utf-8 -*-
"""统一指标 · 独立复核（metrics-review-0.1.0）。

它是什么
--------
拿**落盘的净值数据**（回测的 `signal_backtest_daily`、模拟的 `simulation_daily`）
把九项指标独立重算一遍，再与库里存的报告值逐项比对。超容差就报出来。

三条硬约束（落在代码里，不是落在注释里）
---------------------------------------
1. **不 import 本项目任何模块** —— 尤其不 import `src/quant/metrics.py`。
   九项在这里用最朴素的 for 循环 + `math` 重写一遍。写两遍不算浪费：
   一遍写错、另一遍跟着一起错的概率，远小于「调用一下看它没报错」。
2. **`TRADING_DAYS_PER_YEAR = 244` 在本文件内独立硬编码** —— 刻意不复用指标
   模块的常量，防「两处一起错」。（本项目里 244 共三处，用途见交付文档第六节。）
3. **复核必须可能变红**。本脚本自带一条对抗判据（M6）：在工作库副本上人为
   篡改一个报告值，复核**必须**报出 —— 每次运行都真构造一次违规。
   「永远绿的检查」值得怀疑，所以这里不让它有机会永远绿。

为什么用 math 而不用 numpy（Q17，2026-10-16 已追认）
----------------------------------------------
规格写的是「直接循环 + numpy/math」。本项目 `requirements.txt` 的原则是
「能少则少，只用标准库，不装也能跑」，全项目没有一处 import numpy。
九项都是标量运算，`math` 足够，且能保证复核脚本在最小环境下跑得起来。
**已请用户追认：就用 math，不装 numpy**（Q17）。

「超容差」与「工具故障」是两回事（Q19，2026-10-16 已拍板）
------------------------------------------------------
· `error=True`  = **工具没跑完**（复核自己抛了异常）。此时**不写 monitor** ——
  把自己的 bug 伪装成数据异常，比不报更糟。
· 超容差        = **数据发现**（复核跑完了，是落库数据本身对不上）。
  此时照常报告 + 写 `monitor_heartbeat(layer='metrics')`，并且**不修数据、不改
  业务代码**（改它等于改业务行为，属另一条线）。自检里单列一节打印，退出码仍非零。

用法
----
    python scripts/verify_metrics.py                 # 扫全库所有 run，逐项 PASS/FAIL
    python scripts/verify_metrics.py --run bt-xxx    # 只查一个 run
    python scripts/verify_metrics.py --layer backtest --limit 5
    python qs.py metrics-selfcheck                   # 同一个 main()（Q13）

退出码：0 = 全过；1 = 有数据发现或工具故障；2 = 用法/库路径不对。
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import shutil
import sqlite3
import sys
import tempfile

VERIFY_METRICS_VERSION = "metrics-review-0.1.0"

# ★ 独立硬编码：刻意不复用 src/quant/metrics.py 的 TRADING_DAYS_PER_YEAR，
#   防「两处一起错」。这里的 244 与那里的 244 各自独立存在，是刻意的。
TRADING_DAYS_PER_YEAR = 244

NAN = float("nan")

# 规格给定的容差
TOL_ABS = 1e-9            # 总收益 / 年化 / MDD / 胜率 / 换手：绝对容差
TOL_SHARPE_REL = 1e-6     # 夏普：相对容差
# 夏普相对容差再垫一个极小的绝对下限，避免「期望值恰好为 0」时容差也为 0
TOL_SHARPE_FLOOR = 1e-12

# 少数项的容差必须按**落库精度**给，而不是按规格的 1e-9 —— 原因是物理上的：
# 模拟层的 `max_drawdown` 是批0/批1 用**未四舍五入**的总资产算出来的，
# 而复核只能从「按分入账」的 simulation_daily 净值列复原，两者天然差一个
# 入账精度（10 万本金上 1 分钱 ≈ 1e-7 相对误差）。实测最大偏差 6.4e-08，
# 规格的 1e-9 在这里不可达。处理方式：按入账精度给到 1e-6，
# **并且在输出里显式标注**（不是偷偷放宽容差）。
# ⚠️ 这一处需要在交付文档疑问清单里请你追认（Q18）。
TOL_BY_LAYER_ITEM = {
    ("simulation", "max_drawdown"):
        (1e-6, "按落库精度 1e-6（净值按分入账，1e-9 物理上不可达）"),
}

_HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.dirname(_HERE)
DEFAULT_DB = os.path.join(PROJECT_ROOT, "data", "quant_data.db")

LINE = "-" * 78
RULE = "=" * 78

# 监控层落点（Q11 拍板：沿用 monitor_heartbeat，新增 layer='metrics'）
MONITOR_LAYER = "metrics"

# 逐项对照表：`(落库列名, 独立重算里的键, 中文名)`。
# 九项里「胜率」在回测 run 表里名字被**逐笔口径**的 win_rate 占着，
# 所以组合口径那一项统一叫 win_rate_daily（日收益口径的胜率）。
# 模拟层的「总收益」列叫 total_pnl_pct（层内既有命名），重算侧统一叫 total_return。
ITEMS_BACKTEST = (
    ("total_return", "total_return", "总收益"),
    ("annual_return", "annual_return", "精确年化"),
    ("max_drawdown", "max_drawdown", "最大回撤"),
    ("win_rate_daily", "win_rate_daily", "胜率（组合日收益）"),
    ("sharpe", "sharpe", "夏普"),
    ("turnover_total", "turnover_total", "总换手"),
    ("turnover_annual", "turnover_annual", "年化换手"),
    ("n_days", "n_days", "n_days"),
)
ITEMS_SIMULATION = (
    ("total_pnl_pct", "total_return", "总收益"),
    ("annual_return", "annual_return", "精确年化"),
    ("max_drawdown", "max_drawdown", "最大回撤"),
    ("win_rate_daily", "win_rate_daily", "胜率（日收益）"),
    ("sharpe", "sharpe", "夏普"),
    ("turnover_total", "turnover_total", "总换手"),
    ("turnover_annual", "turnover_annual", "年化换手"),
    ("n_days", "n_days", "n_days"),
)
# 第 1 项（权益曲线）不在上面两张表里：它是**序列**，走逐行比对，
# 见 _cmp_series()。上面八项 = 九项去掉权益曲线。


# ===========================================================================
# 一、九项指标的独立实现（直接循环 + math，**不调用任何项目代码**）
# ===========================================================================
def _to_float(v) -> float:
    """None / 非数 → NaN（库里的 NULL 读出来就是 None）。"""
    if v is None:
        return NAN
    try:
        return float(v)
    except (TypeError, ValueError):
        return NAN


def _bad(v: float) -> bool:
    return math.isnan(v) or math.isinf(v)


def _finite(values):
    """去掉 NaN / ±inf 之后的有效值（夏普、胜率的分母口径）。"""
    return [v for v in values if not _bad(v)]


def equity_curve(daily_returns):
    """1. 权益曲线：E[0] = 1，E_t = E_{t-1} × (1 + R_t)。

    E[0] = 1 是约定值（起点），不是从 R_0 算出来的 —— R_0 本来就是 NaN。
    第 0 位之后逐根复利；遇到 NaN 的那一根按「收益 0」处理（净值原地不动）。
    """
    rets = [_to_float(r) for r in (daily_returns or ())]
    if not rets:
        return []
    curve = [1.0]
    for i in range(1, len(rets)):
        r = rets[i]
        curve.append(curve[-1] if _bad(r) else curve[-1] * (1.0 + r))
    return curve


def total_return(daily_returns) -> float:
    """2. 总收益 = E[-1] / E[0] − 1。"""
    curve = equity_curve(daily_returns)
    if not curve:
        return NAN
    return curve[-1] / curve[0] - 1.0


def annual_return(daily_returns) -> float:
    """3. 精确年化 = (1 + 总收益) ^ (244 / N) − 1，N = n_days。

    必须用幂运算做几何外推；`总收益 × 244 / N` 那种线性近似是禁止的。
    边界：N ≤ 0 → NaN；1 + 总收益 ≤ 0（本金亏光）→ −1.0。
    """
    n = count_days(daily_returns)
    if n <= 0:
        return NAN
    tr = total_return(daily_returns)
    if _bad(tr):
        return NAN
    base = 1.0 + tr
    if base <= 0.0:
        return -1.0
    return base ** (TRADING_DAYS_PER_YEAR / float(n)) - 1.0


def max_drawdown(daily_returns) -> float:
    """4. 最大回撤 = max_t (1 − E_t / max_{s≤t} E_s)，**报正数**。

    沿曲线维护历史峰值，逐点算「离峰值掉了多少」，取最深的一段。
    0.05 表示最深亏掉 5%，不是 −5%。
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


def sharpe(daily_returns) -> float:
    """5. 夏普 = mean(R) / std(R, ddof=1) × √244，无风险利率 RF = 0。

    R 取去掉 NaN 之后的有效日收益；标准差用**样本标准差**（分母 n−1）。
    边界（返回 NaN，不硬凑数）：有效样本 < 2；标准差 == 0。
    """
    rs = _finite([_to_float(r) for r in (daily_returns or ())])
    n = len(rs)
    if n < 2:
        return NAN
    mean = sum(rs) / float(n)
    var = sum((r - mean) ** 2 for r in rs) / float(n - 1)
    std = math.sqrt(var)
    if std == 0.0:
        return NAN
    return mean / std * math.sqrt(TRADING_DAYS_PER_YEAR)


def win_rate(daily_returns) -> float:
    """6. 胜率 = #{R_t > 0} / N。★ R_t == 0 **记负、不计胜**（严格大于 0）。"""
    rs = _finite([_to_float(r) for r in (daily_returns or ())])
    n = len(rs)
    if n == 0:
        return NAN
    return sum(1 for r in rs if r > 0) / float(n)


def turnover_total(weights) -> float:
    """7. 总换手 = Σ |w_t − w_{t-1}|（t ≥ 1）。约定 w_0 = 0（起点空仓）。

    权重里的 NaN 按 0 处理（那天的仓位未知，当成不持有）。
    """
    w = [_to_float(x) for x in (weights or ())]
    if not w:
        return 0.0
    prev = 0.0 if _bad(w[0]) else w[0]
    total = 0.0
    for i in range(1, len(w)):
        cur = 0.0 if _bad(w[i]) else w[i]
        total += abs(cur - prev)
        prev = cur
    return total


def turnover_annual(weights, n) -> float:
    """8. 年化换手 = 总换手 × 244 / N。N 与年化收益、夏普共用同一个 n_days。"""
    n = int(n)
    if n <= 0:
        return NAN
    return turnover_total(weights) * TRADING_DAYS_PER_YEAR / float(n)


def count_days(daily_returns) -> int:
    """9. n_days = 非 NaN 日收益数（所有「除以 N」的口径都用它）。"""
    return len(_finite([_to_float(r) for r in (daily_returns or ())]))


def recompute(daily_returns, weights) -> dict:
    """九项一次算全（不再经过任何项目模块）。"""
    n = count_days(daily_returns)
    return {
        "equity": equity_curve(daily_returns),
        "total_return": total_return(daily_returns),
        "annual_return": annual_return(daily_returns),
        "max_drawdown": max_drawdown(daily_returns),
        "sharpe": sharpe(daily_returns),
        "win_rate_daily": win_rate(daily_returns),
        "turnover_total": turnover_total(weights),
        "turnover_annual": turnover_annual(weights, n),
        "n_days": n,
    }


def series_from_nav(total_values, position_values=None):
    """把「每日总资产序列」倒推成 (daily_returns, weights)。

    `total_values[0]` 必须是起点（初始资金、空仓），返回两条与输入等长的序列：
        daily_returns[0] = NaN；daily_returns[t] = total[t]/total[t-1] − 1
        weights[0]       = 0.0；weights[t]       = position[t]/total[t]
    """
    totals = [_to_float(v) for v in (total_values or ())]
    poss = [_to_float(v) for v in (position_values or ())]
    rets, wts = [], []
    for t, tv in enumerate(totals):
        if t == 0:
            rets.append(NAN)
            wts.append(0.0)
            continue
        prev = totals[t - 1]
        rets.append(NAN if (_bad(prev) or prev == 0.0 or _bad(tv))
                    else tv / prev - 1.0)
        pv = poss[t] if t < len(poss) else NAN
        wts.append(0.0 if (_bad(tv) or tv == 0.0 or _bad(pv)) else pv / tv)
    return rets, wts


# ===========================================================================
# 二、比对
# ===========================================================================
def compare(name: str, expect, got, override=None):
    """比对一项。返回 (是否通过, 偏差, 容差, 说明)。

    口径：
      · `expect`（落库值）是 NULL → 调用方已判为 gap，不会走到这里；
      · 两边都「数学上无定义」（一个 NULL / 一个 NaN）→ 一致；
      · 一边有值一边无定义 → 不一致（这是真问题：该落 NULL 的落了数，反之亦然）；
      · n_days 精确相等；夏普相对 1e-6；其余绝对 1e-9。

    `override=(tol, how)`：少数项的容差按**落库精度**给（见 TOL_BY_LAYER_ITEM），
    由调用方按 `(layer, 落库列名)` 查出来传进来。传了就用它，**并在说明里
    显式写清为什么**（绝不偷偷放宽）。
    """
    got_none = (got is None) or _bad(_to_float(got))
    exp_none = (expect is None) or _bad(_to_float(expect))

    if name == "n_days":
        if exp_none and got_none:
            return True, 0.0, 0.0, "两边都无定义"
        if exp_none or got_none:
            return False, float("inf"), 0.0, "一边有值一边无定义"
        e, g = int(expect), int(got)
        return e == g, float(e - g), 0.0, "精确相等（整数）"

    if exp_none and got_none:
        return True, 0.0, 0.0, "两边都无定义（该落 NULL 就落 NULL）"
    if exp_none or got_none:
        return False, float("inf"), 0.0, "一边有值一边无定义"

    e, g = _to_float(expect), _to_float(got)
    if name == "sharpe":
        tol = abs(e) * TOL_SHARPE_REL + TOL_SHARPE_FLOOR
        how = "相对 1e-6"
    elif override is not None:
        # 按落库精度给的例外容差（TOL_BY_LAYER_ITEM）。说明只给短标签，
        # 原因由调用方放进 note 里逐行打印（见 _check_run_inner）。
        tol, _why = override
        how = "例外 %.0e" % tol
    else:
        tol = TOL_ABS
        how = "绝对 1e-9"
    diff = abs(g - e)
    return diff <= tol, diff, tol, how


def _cmp_series(name, expect, got):
    """逐行比对两条序列（第 1 项权益曲线用）。返回 (是否通过, 最大偏差, 行数)。"""
    n = min(len(expect), len(got))
    if len(expect) != len(got):
        return False, float("inf"), n
    worst = 0.0
    for i in range(n):
        e, g = _to_float(expect[i]), _to_float(got[i])
        if _bad(e) and _bad(g):
            continue
        if _bad(e) or _bad(g):
            return False, float("inf"), n
        d = abs(g - e)
        if d > worst:
            worst = d
    return worst <= TOL_ABS, worst, n


# ===========================================================================
# 三、从库里读 + 复核
# ===========================================================================
def _connect(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    return conn


def _has_table(conn, table: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (str(table),)).fetchone() is not None


def _columns(conn, table: str):
    return [str(r[1]) for r in conn.execute("PRAGMA table_info(%s)" % table)]


def _row_dict(conn, sql, args=()):
    row = conn.execute(sql, args).fetchone()
    return dict(row) if row is not None else None


def load_backtest_series(conn, run_id: str):
    """回测的净值序列：起点行 + 每日 equity / position_value。

    返回 (totals, poss, rows)：totals 拿来倒推日收益，poss 拿来算仓位。
    注意**不读** `daily_return` / `weight` 两列 —— 那两列是批1 存下来的中间量，
    用它们当输入就等于「拿被检查者的答案去检查被检查者」。要用它们的是
    `series_consistency()` 那条附加判据。
    """
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM signal_backtest_daily WHERE run_id = ? ORDER BY trade_date",
        (str(run_id),))]
    totals = [r["equity"] for r in rows]
    poss = [r["position_value"] for r in rows]
    return totals, poss, rows


def load_simulation_series(conn, run_id: str):
    """模拟的净值序列：起点（初始资金、空仓）+ simulation_daily 逐日。"""
    run = _row_dict(conn, "SELECT * FROM simulation_run WHERE run_id = ?",
                    (str(run_id),))
    if run is None:
        return None, None, None, None
    rows = [dict(r) for r in conn.execute(
        "SELECT * FROM simulation_daily WHERE run_id = ? ORDER BY trade_date",
        (str(run_id),))]
    totals = [_to_float(run.get("initial_cash"))] + [r["total_value"] for r in rows]
    poss = [0.0] + [r["position_value"] for r in rows]
    return totals, poss, rows, run


def series_consistency(rows, rets, wts, ret_key, w_key):
    """附加判据：倒推出来的 R_t / w_t 与库里存的那两列是否逐行自洽。

    这一步和九项无关，但它能抓住「曲线对了、逐日收益列被改过」这种不一致 ——
    只比九个汇总值的话，这种改动是看不出来的。
    """
    if not rows or ret_key not in rows[0] or w_key not in rows[0]:
        return None
    worst_r = worst_w = 0.0
    for i, row in enumerate(rows):
        r_db = _to_float(row.get(ret_key))
        w_db = _to_float(row.get(w_key))
        r_calc = rets[i] if i < len(rets) else NAN
        w_calc = wts[i] if i < len(wts) else NAN
        if not (_bad(r_db) and _bad(r_calc)):
            if _bad(r_db) or _bad(r_calc):
                return False, float("inf"), 0.0
            worst_r = max(worst_r, abs(r_calc - r_db))
        if not (_bad(w_db) and _bad(w_calc)):
            if _bad(w_db) or _bad(w_calc):
                return False, float("inf"), 0.0
            worst_w = max(worst_w, abs(w_calc - w_db))
    return (worst_r <= TOL_ABS and worst_w <= TOL_ABS), max(worst_r, worst_w), TOL_ABS


def _normalize(values):
    """把净值序列的**起点归一到 1**（第 1 项权益曲线的定义就是 E[0]=1）。"""
    vals = [_to_float(v) for v in (values or ())]
    if not vals:
        return []
    base = vals[0]
    if _bad(base) or base == 0.0:
        return vals
    return [v / base for v in vals]


def _drawdown_consistency(rows, rets):
    """附加判据（模拟层）：由净值曲线重算的**逐日回撤**应等于库里那列。

    模拟层的 `simulation_daily.drawdown` 是每日盯市时算好存下来的；这里换一条
    路径（从落盘净值曲线独立重算）再算一遍。两条路径给出的数应当一致 ——
    能抓住「净值被改过、逐日回撤列没跟着改」这类不一致。
    起点按 `peak = E[0]` 起（与 simulation_core 的 `peak = initial_cash` 同口径）。
    """
    if not rows or "drawdown" not in rows[0]:
        return None
    curve = equity_curve(rets)
    peak = curve[0] if curve else 1.0
    worst = 0.0
    for i, row in enumerate(rows):
        idx = i + 1                      # 第 0 位是起点，rows[0] 对 curve[1]
        e = curve[idx] if idx < len(curve) else NAN
        if _bad(e):
            return False, float("inf"), 0.0
        if e > peak:
            peak = e
        dd_calc = (1.0 - e / peak) if peak > 0 else 0.0
        dd_db = _to_float(row.get("drawdown"))
        if _bad(dd_db):
            return False, float("inf"), 0.0
        worst = max(worst, abs(dd_calc - dd_db))
    # ⚠️ 这条判据的容差不是 1e-9：净值列落库时按「分」四舍五入（REAL 存 round(x,2)），
    #    而原始逐日回撤是用未四舍五入的总资产算的。十万本金上 1 分钱 ≈ 1e-7 相对误差，
    #    量级上就超过了 1e-9，所以这里按「入账精度」给容差：1e-6。
    #    这不是放宽标准，而是承认「落库精度决定了能验到什么程度」。
    tol = 1e-6
    return worst <= tol, worst, tol


def check_run(conn, layer: str, run_id: str, trade_date=None,
              items=None, mark: bool = True) -> dict:
    """复核一个 run。

    layer 取 'backtest' / 'simulation'。
    mark=True 且出现超容差时，把该 run 标记异常写进 monitor_heartbeat。
    返回结论字典（永不抛 —— 复核不该把调用方的 run 搞挂）。
    """
    try:
        return _check_run_inner(conn, layer, run_id, trade_date, items, mark)
    except Exception as exc:                       # noqa: BLE001
        # 复核工具自己坏了 ≠ 这个 run 的数据错了，所以**不写 monitor**
        # （写 monitor 的前提是「比过了」；把工具故障伪造成数据异常更糟）。
        return {
            "run_id": str(run_id), "layer": layer, "ok": False, "error": True,
            "detail": "复核未能完成：%s: %s" % (type(exc).__name__, exc),
            "checked": [], "gaps": [], "fail_count": 0, "compared": 0,
        }


def _check_run_inner(conn, layer, run_id, trade_date, items, mark) -> dict:
    if layer == "backtest":
        item_defs = (items or ITEMS_BACKTEST)
        if not _has_table(conn, "signal_backtest_run"):
            return _missing(conn, layer, run_id, "库里没有 signal_backtest_run 表")
        run = _row_dict(conn, "SELECT * FROM signal_backtest_run WHERE run_id = ?",
                        (str(run_id),))
        if run is None:
            return _missing(conn, layer, run_id, "库里没有这个回测 run")
        totals, poss, rows = load_backtest_series(conn, run_id)
        if not rows:
            return _missing(conn, layer, run_id,
                            "该 run 没有落库的组合净值曲线（历史 run 未重跑，无对照物）")
        rets, wts = series_from_nav(totals, poss)
        trade_date = trade_date or run.get("end_date")
        # 真交叉验证：倒推出来的 R_t / w_t 与库里存的那两列逐行自洽吗？
        consist = series_consistency(rows, rets, wts, "daily_return", "weight")
        consist_label = "曲线自洽（倒推 R/w vs 落库 daily_return/weight 两列）"
        cols = _columns(conn, "signal_backtest_run")
    elif layer == "simulation":
        item_defs = (items or ITEMS_SIMULATION)
        if not _has_table(conn, "simulation_run"):
            return _missing(conn, layer, run_id, "库里没有 simulation_run 表")
        totals, poss, rows, run = load_simulation_series(conn, run_id)
        if run is None:
            return _missing(conn, layer, run_id, "库里没有这个模拟 run")
        if not rows:
            return _missing(conn, layer, run_id,
                            "该 run 没有落库的每日净值曲线，无对照物")
        rets, wts = series_from_nav(totals, poss)
        trade_date = trade_date or run.get("end_date")
        # 真交叉验证：由净值曲线重算的**逐日回撤**应等于 simulation_daily.drawdown。
        # 这一步和九项无关，但它能抓住「净值被改过、逐日回撤列没跟着改」——
        # 只比九个汇总值的话，这种改动是看不出来的。
        consist = _drawdown_consistency(rows, rets)
        consist_label = "曲线自洽（重算逐日回撤 vs 落库 drawdown 列）"
        cols = _columns(conn, "simulation_run")
    else:
        return _missing(conn, layer, run_id, "未知的层：%s" % layer)

    calc = recompute(rets, wts)

    checked, gaps = [], []
    for db_key, calc_key, label in item_defs:
        if db_key not in cols:
            gaps.append({"item": db_key, "label": label, "why": "该列还没建（未落库）"})
            continue
        exp = run.get(db_key)
        got = calc.get(calc_key)
        # 少数项的容差按落库精度给（TOL_BY_LAYER_ITEM），按 (层, 落库列名) 查。
        override = TOL_BY_LAYER_ITEM.get((layer, db_key))
        ok, diff, tol, how = compare(calc_key, exp, got, override)
        if exp is None:
            # 落库为 NULL：可能「数学上无定义」，也可能「老 run 没补空」。
            # 库里读不出原因，那就如实记为「无对照物」，不当成通过。
            gaps.append({"item": db_key, "label": label,
                         "why": "落库为 NULL（无定义或未补空），本次不比对",
                         "calc": None if _bad(_to_float(got)) else _to_float(got)})
            continue
        checked.append({
            "item": db_key, "label": label, "db": _to_float(exp),
            "calc": None if _bad(_to_float(got)) else _to_float(got),
            "diff": diff, "tol": tol, "how": how, "ok": bool(ok),
            "note": (override[1] if override is not None else None),
        })

    # 第 1 项：权益曲线逐行比对。
    # 对照物 = 「起点归一后的落库净值序列」（起点归一到 1，与第 1 项的定义一致）；
    # 独立重算侧是「由落库日收益累乘回来的曲线」。两者都从落库列出发，
    # 所以这条判据检验的是**起点为 1、逐行复利能还原、没有断行**，不是绝对值来源。
    equity_expect = _normalize(totals)
    ok_curve, diff_curve, n_rows = _cmp_series(
        "equity", equity_expect, calc["equity"])
    checked.insert(0, {
        "item": "equity", "label": "权益曲线（逐行）", "db": None,
        "calc": None, "diff": diff_curve, "tol": TOL_ABS,
        "how": "绝对 1e-9（逐行）", "ok": bool(ok_curve),
        "rows": n_rows, "note": "第 1 项是序列，逐行比",
    })

    # 附加：逐行交叉验证（回测看 R/w 两列，模拟看逐日回撤列）
    if consist is not None:
        ok_c, diff_c, tol_c = consist
        # 这两条判据的容差也按落库精度走（模拟层逐日回撤是「按分入账」的净值
        # 复原出来的）；显示容差取判据自己给的值，不硬写 1e-9。
        checked.append({
            "item": "series_consistency", "label": consist_label,
            "db": None, "calc": None, "diff": diff_c, "tol": tol_c,
            "how": ("绝对 1e-9（逐行）" if tol_c == TOL_ABS
                    else "例外 %.0e（逐行）" % tol_c), "ok": bool(ok_c),
            "note": (None if tol_c == TOL_ABS
                     else "按落库精度给容差（逐行）：逐日值按分入账，1e-9 物理上不可达"),
        })

    fails = [c for c in checked if not c["ok"]]
    result = {
        "run_id": str(run_id), "layer": layer, "trade_date": trade_date,
        "ok": not fails, "error": False, "fail_count": len(fails),
        "checked": checked, "gaps": gaps, "compared": len(checked),
        "detail": _summarize(checked, fails, gaps),
    }
    # 心跳是「当前状态」，不是历史流水（表主键 (layer, trade_date) + UPSERT）：
    # 通过也要写一条 ok 把历史失败覆盖掉，否则一旦失败过一次就永远显示失败
    # （2026-10-17 卡④：Q19 修好后看板仍停在 missing，就是这么来的）。
    if mark and trade_date not in (None, ""):
        if fails:
            _mark_heartbeat(conn, trade_date, run_id, "missing",
                            "独立复核未通过：%s" % "、".join(
                                "%s 差 %s（容差 %s）" % (f["label"], _fmt(f["diff"]),
                                                        _fmt(f["tol"]))
                                for f in fails))
            result["marked"] = True
        else:
            _mark_heartbeat(conn, trade_date, run_id, "ok",
                            "独立复核通过：%s" % _summarize(checked, fails, gaps))
            result["marked"] = True
    return result


def _missing(conn, layer, run_id, why) -> dict:
    return {"run_id": str(run_id), "layer": layer, "ok": True, "error": False,
            "skipped": True, "checked": [], "gaps": [], "fail_count": 0,
            "compared": 0, "detail": why}


def _summarize(checked, fails, gaps) -> str:
    if fails:
        return "有 %d 项超容差：%s" % (
            len(fails), "、".join(f["label"] for f in fails))
    if not checked:
        return "库里没有可比对的值，本次未复核"
    extra = ("；另有 %d 项无对照物" % len(gaps)) if gaps else ""
    return "%d 项全在容差内%s" % (len(checked), extra)


def _fmt(v) -> str:
    if v is None:
        return "-"
    f = _to_float(v)
    if _bad(f):
        return "-"
    if f == 0.0:
        return "0"
    if abs(f) < 1e-4:
        return "%.3e" % f
    return "%.12g" % f


def _mark_heartbeat(conn, trade_date, run_id, status, detail) -> bool:
    """把这一天的指标复核状态写进监控层（通过写 ok、超容差写 missing）。

    落点：`monitor_heartbeat(layer='metrics')`。`monitor_heartbeat` 主键是
    `(layer, trade_date)`、layer 无取值约束，加一层不需要动既有表结构；
    写入方式与审计层 `layer='audit'` 完全同款（先例见 simulation_core）。
    ⚠️ status 现有三档 ok/missing/skip 没有「异常」档，超容差用 missing 表示
    「该日指标复核未通过」。语义将就之处已写进交付文档疑问清单（Q11）。
    """
    if trade_date in (None, ""):
        return False
    try:
        conn.execute(
            "INSERT INTO monitor_heartbeat (layer, trade_date, status, "
            "last_record_id, detail) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(layer, trade_date) DO UPDATE SET "
            "status=excluded.status, last_record_id=excluded.last_record_id, "
            "detail=excluded.detail",
            (MONITOR_LAYER, str(trade_date), str(status), str(run_id),
             str(detail)))
        conn.commit()
        return True
    except sqlite3.Error:
        # 监控层写不进去不该把复核本身搞挂：结论已经返回给调用方了。
        return False


# ===========================================================================
# 四、扫描全库
# ===========================================================================
def list_runs(conn, layer: str, limit=None, only_run=None):
    out = []
    if layer in ("backtest", "all") and _has_table(conn, "signal_backtest_run"):
        sql = ("SELECT run_id, end_date, created_at FROM signal_backtest_run "
               "ORDER BY created_at DESC, run_id DESC")
        args = ()
        if only_run:
            sql = ("SELECT run_id, end_date, created_at FROM signal_backtest_run "
                   "WHERE run_id = ?")
            args = (str(only_run),)
        for r in conn.execute(sql, args):
            out.append(("backtest", dict(r)))
    if layer in ("simulation", "all") and _has_table(conn, "simulation_run"):
        sql = ("SELECT run_id, end_date, created_at FROM simulation_run "
               "ORDER BY created_at DESC, run_id DESC")
        args = ()
        if only_run:
            sql = ("SELECT run_id, end_date, created_at FROM simulation_run "
                   "WHERE run_id = ?")
            args = (str(only_run),)
        for r in conn.execute(sql, args):
            out.append(("simulation", dict(r)))
    if limit:
        out = out[:int(limit)]
    return out


def scan(conn, layer="all", limit=None, only_run=None, mark=True):
    results = []
    for lay, meta in list_runs(conn, layer, limit=limit, only_run=only_run):
        res = check_run(conn, lay, meta["run_id"], trade_date=meta.get("end_date"),
                        mark=mark)
        res["created_at"] = meta.get("created_at")
        results.append(res)
    return results


# ===========================================================================
# 五、自检（M1~M7）
# ===========================================================================
def check_independence():
    """M1：本脚本零项目 import（尤其不 import 指标模块）。真扫源码，不看声明。"""
    src = io.open(os.path.abspath(__file__), encoding="utf-8").read()
    # 去掉注释与文档字符串里的字样，只看代码行
    code_lines = []
    for raw in src.splitlines():
        line = raw.split("#", 1)[0]
        code_lines.append(line)
    code = "\n".join(code_lines)
    bad = []
    # ⚠️ 针脚字符串一律**拼接**再比：本函数自己的源码里就写着这些模式，
    #    直接写字面量会被自己扫到（「自指假阳性」，项目里踩过这个坑）。
    patterns = (("from ", "quant"), ("import ", "quant"), ("quant", ".metrics"),
                ("import ", "metrics"), ("from ", "metrics"))
    for a, b in patterns:
        if (a + b) in code:
            bad.append(a + b)
    # 自指假阳性防护：本检查器的针脚字符串本身不能算命中 —— 上面这些模式
    # 都是拼接/短串，不会出现在检查器自己的代码行里（下面这行是空的结论）。
    if bad:
        return False, "脚本里出现了项目 import：%s" % "、".join(bad)
    # 反向确认：本文件确实定义了九项（而不是靠 import 借来的）
    must = ("equity_curve", "total_return", "annual_return", "max_drawdown",
            "sharpe", "win_rate", "turnover_total", "turnover_annual",
            "count_days")
    missing = [m for m in must if ("def %s(" % m) not in src]
    if missing:
        return False, "九项没有全部在本脚本内实现：%s" % "、".join(missing)
    return True, "零项目 import；九项在本脚本内以循环+math 独立实现"


def check_constant_independent():
    """M2：244 在本脚本内独立硬编码，且与指标模块源码里的值一致。

    刻意**不 import** 指标模块 —— 用正则去读它的源码文本。
    """
    import re
    if TRADING_DAYS_PER_YEAR != 244:
        return False, "本脚本的 244 被改成了 %r" % (TRADING_DAYS_PER_YEAR,)
    src = io.open(os.path.abspath(__file__), encoding="utf-8").read()
    if not re.search(r"^TRADING_DAYS_PER_YEAR = 244\b", src, re.M):
        return False, "本脚本里没有找到独立硬编码的 TRADING_DAYS_PER_YEAR = 244"
    peer = os.path.join(PROJECT_ROOT, "src", "quant", "metrics.py")
    if not os.path.isfile(peer):
        return True, "本脚本独立硬编码 244；指标模块不在磁盘上（无法比对，非失败）"
    text = io.open(peer, encoding="utf-8").read()
    m = re.search(r"^TRADING_DAYS_PER_YEAR = (\d+)", text, re.M)
    if not m:
        return False, "指标模块里找不到 TRADING_DAYS_PER_YEAR 的定义"
    if int(m.group(1)) != TRADING_DAYS_PER_YEAR:
        return False, "两处 244 不一致：本脚本 %d、指标模块 %s（正是这条判据要抓的事）" % (
            TRADING_DAYS_PER_YEAR, m.group(1))
    return True, "两处各自独立硬编码，值一致（本脚本 %d / 指标模块 %s）" % (
        TRADING_DAYS_PER_YEAR, m.group(1))


def check_coverage(results):
    """M5：至少有一个 run 的九项**全部**有对照物。

    防的是「全库 run 都只有 NULL → 一条都没比 → 于是全绿」这种假绿。
    """
    full = []
    for res in results:
        if res.get("skipped"):
            continue
        if res.get("compared", 0) >= 9:
            full.append(res["run_id"])
    if full:
        return True, "有 %d 个 run 九项全部有对照物（例：%s）" % (
            len(full), full[0])
    skipped = sum(1 for r in results if r.get("skipped"))
    return False, ("没有任何 run 九项齐全：扫到 %d 个 run，其中 %d 个无净值曲线/"
                   "无对照物。九项可比对的前提是「先重跑一期」——"
                   "本判据就是为了不让这种情形悄悄变绿。" % (len(results), skipped))


def check_tamper(db_path):
    """M6：人为篡改报告值任一项 → 复核**必须**报出。

    在**工作库副本**上做（主库一个字节都不碰）：先验副本上该 run 复核通过，
    再把 `annual_return` 改成一个错得离谱的数，复核必须 FAIL 且写出监控记录。
    """
    tmpdir = tempfile.mkdtemp(prefix="qs_metrics_tamper_")
    copy_path = os.path.join(tmpdir, "tamper.db")
    try:
        shutil.copyfile(db_path, copy_path)
        conn = _connect(copy_path)
        try:
            row = conn.execute(
                "SELECT run_id, end_date, annual_return FROM signal_backtest_run "
                "WHERE annual_return IS NOT NULL ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            if row is None:
                return None, "库里还没有带年化指标的 run，跳过篡改演示（不判失败）"
            run_id, end_date = str(row["run_id"]), row["end_date"]
            good = row["annual_return"]
            before = check_run(conn, "backtest", run_id, trade_date=end_date,
                               mark=False)
            if not before["ok"]:
                return False, ("篡改前的基线复核就没过，演示无法进行：%s"
                               % before["detail"])
            # 真构造违规：把年化改成「真值 + 0.5」，远超 1e-9 容差
            conn.execute(
                "UPDATE signal_backtest_run SET annual_return = ? WHERE run_id = ?",
                (float(good) + 0.5, run_id))
            conn.commit()
            after = check_run(conn, "backtest", run_id, trade_date=end_date,
                              mark=True)
            n_hb = conn.execute(
                "SELECT COUNT(*) FROM monitor_heartbeat WHERE layer = ? AND "
                "trade_date = ? AND last_record_id = ?",
                (MONITOR_LAYER, str(end_date), run_id)).fetchone()[0]
            hb = conn.execute(
                "SELECT status, detail FROM monitor_heartbeat WHERE layer = ? AND "
                "trade_date = ? AND last_record_id = ?",
                (MONITOR_LAYER, str(end_date), run_id)).fetchone()
        finally:
            conn.close()
        if after["ok"]:
            return False, "篡改了 annual_return 却仍然报通过 —— 这正是「永远绿的检查」"
        if not n_hb:
            return False, "篡改后报出了问题，但没有写 monitor_heartbeat(layer='metrics')"
        hit = [c for c in after["checked"]
               if c["item"] == "annual_return" and not c["ok"]]
        if not hit:
            return False, "复核报 FAIL 了，但不是年化那一项（定位不准）"
        return True, ("篡改 %s 的 annual_return（真值 %.6f → %.6f）后，复核报出"
                      "「%s」；监控已记：status=%s"
                      % (run_id, float(good), float(good) + 0.5,
                         after["detail"], hb["status"] if hb else "-"))
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def check_auto_wired():
    """M7：自动复核确实接在回测 / 模拟 run 的收尾（扫两处调用点）。"""
    targets = (
        ("回测", os.path.join(PROJECT_ROOT, "src", "quant", "signals",
                            "backtest_core.py")),
        ("模拟", os.path.join(PROJECT_ROOT, "src", "quant", "simulation",
                            "simulation_core.py")),
    )
    hits = []
    for label, path in targets:
        if not os.path.isfile(path):
            return False, "找不到 %s 的源文件：%s" % (label, path)
        text = io.open(path, encoding="utf-8").read()
        if "metrics_check" not in text:
            return False, "%s 层的 run 收尾没有接独立复核（找不到 metrics_check 调用）" % label
        hits.append(label)
    return True, "回测 / 模拟两层 run 收尾都接了自动复核（%s）" % "、".join(hits)


def check_review_completed(results):
    """M3：逐 run 复核**都跑完了** —— 没有任何一个 run 是「工具故障」。

    注意这条查的是**工具健康**，不是数据健康：`error=True` 才是失败
    （复核自己抛异常）。数据对不对是「数据发现」，单列一节报，不混进来
    （Q19：把工具故障与数据问题混成一条判据，两边都会看不清）。
    """
    if not results:
        return False, "库里没有可复核的 run，复核等于什么都没做"
    errors = [r for r in results if r.get("error")]
    if errors:
        return False, "有 %d 个 run 的复核中途出错（工具故障）：%s" % (
            len(errors), "、".join("%s：%s" % (r["run_id"], r.get("detail"))
                                   for r in errors[:3]))
    done = [r for r in results if not r.get("skipped")]
    return True, ("%d 个 run 全部复核完成、无工具故障（其中 %d 个有净值曲线可比对，"
                  "%d 个无对照物而跳过）"
                  % (len(results), len(done), len(results) - len(done)))


def check_alarm_landed(conn, failed_runs):
    """M4：超容差的 run 必须真的**写进监控**，不是只在屏幕上红一下。

    「报出来」和「报警落到监控层」是两件事；这条只查后者。落点由 M6 的
    真篡改演示证明可用，这条证明**本次这些 run 确实都落了**。
    """
    if not failed_runs:
        return True, "本次没有超容差的 run，无需告警（告警落点由 M6 真篡改演示覆盖）"
    bad = []
    for res in failed_runs:
        td = res.get("trade_date")
        row = conn.execute(
            "SELECT status FROM monitor_heartbeat WHERE layer = ? AND "
            "trade_date = ? AND last_record_id = ?",
            (MONITOR_LAYER, str(td), res["run_id"])).fetchone()
        if row is None:
            bad.append(res["run_id"])
    if bad:
        return False, ("有 %d 个超容差 run 没写进 monitor_heartbeat(layer='metrics')：%s"
                       % (len(bad), "、".join(bad)))
    return True, ("%d 个超容差 run 都已写入 monitor_heartbeat(layer='metrics', "
                  "status='missing')" % len(failed_runs))


# ===========================================================================
# 六、命令行
# ===========================================================================
def _print_run(res, verbose=True):
    tag = "PASS" if res.get("ok") else "FAIL"
    head = "[%s] %s %s" % (tag, res.get("layer", "?"), res.get("run_id", "?"))
    print(head)
    if res.get("skipped"):
        print("       %s" % res.get("detail", ""))
        return
    print("       %s" % res.get("detail", ""))
    if verbose:
        for c in res.get("checked", []):
            mark = "ok " if c["ok"] else "!! "
            bits = []
            if c.get("note"):
                bits.append(str(c["note"]))
            if c.get("rows"):
                bits.append("行数 %d" % c["rows"])
            extra = ("（%s）" % "；".join(bits)) if bits else ""
            print("       %s%-26s 库 %-14s 算 %-14s 差 %-11s 容差 %-9s%s" % (
                mark, c["label"], _fmt(c["db"]), _fmt(c["calc"]),
                _fmt(c["diff"]), c["how"], extra))
        for g in res.get("gaps", []):
            print("       -- %-26s %s" % (g["label"], g["why"]))


def main(argv=None) -> int:
    """跑一次独立复核。返回退出码：0 全过 / 1 有数据发现或工具故障 / 2 用法不对。"""
    parser = argparse.ArgumentParser(
        prog="verify_metrics.py",
        description="统一指标 · 独立复核（不 import 指标模块，独立重算九项）")
    parser.add_argument("--db", default=None, help="库路径，默认 data/quant_data.db")
    parser.add_argument("--layer", default="all",
                        choices=("all", "backtest", "simulation"),
                        help="只复核某一层，默认两层都查")
    parser.add_argument("--run", default=None, help="只复核指定 run_id")
    parser.add_argument("--limit", default=None, type=int, help="最多查 N 个 run")
    parser.add_argument("--json", action="store_true", help="以 JSON 输出")
    parser.add_argument("--quiet", action="store_true", help="不逐项打印明细")
    args = parser.parse_args(list(argv) if argv is not None else None)

    db_path = args.db or DEFAULT_DB
    if not os.path.isfile(db_path):
        print("找不到库：%s" % db_path, file=sys.stderr)
        print("先跑一次数据层与业务层，或显式 --db 指定。", file=sys.stderr)
        return 2

    print("量化系统 · 统一指标独立复核 %s" % VERIFY_METRICS_VERSION)
    print("库：%s" % db_path)
    print(LINE)

    checks = []                                   # (名称, 通过?, 说明)
    checks.append(("M1", ) + check_independence())
    checks.append(("M2", ) + check_constant_independent())
    checks.append(("M7", ) + check_auto_wired())

    conn = _connect(db_path)
    try:
        # mark=True：超容差就写 monitor_heartbeat(layer='metrics')。
        # 这正是规格要求的「该 run 标异常写 monitor」；自检跑一遍也照做
        # （写入是按 (layer, trade_date) 幂等的，重复跑不会堆垃圾）。
        results = scan(conn, layer=args.layer, limit=args.limit,
                       only_run=args.run, mark=True)

        print("逐 run 结论：")
        if not results:
            print("  （库里没有可复核的 run）")
        for res in results:
            _print_run(res, verbose=not args.quiet)

        checked_runs = [r for r in results if not r.get("skipped")]
        failed_runs = [r for r in checked_runs if not r.get("ok")]
        n_compared = sum(r.get("compared", 0) for r in checked_runs)

        # ---- 数据发现：单列一节，与「工具故障」分开（Q19 拍板）----
        # 复核跑完了、结论就是「这些 run 的落库值对不上」——这是**发现**，
        # 不是本工具的 bug。照原样报出来 + 已写 monitor；**不修数据、不改业务代码**。
        if failed_runs:
            print(LINE)
            print("数据发现（非工具故障）：复核跑完了，是落库数据本身对不上。")
            print("处置：如实报出 + 已写 monitor_heartbeat(layer='metrics')；"
                  "不改数据、不改业务代码（改它属业务行为变更，另议）。")
            for res in failed_runs:
                print("  · %s %s" % (res.get("layer", "?"), res["run_id"]))
                for c in res.get("checked", []):
                    if not c["ok"]:
                        print("      %s：库 %s / 算 %s，差 %s（容差 %s）"
                              % (c["label"], _fmt(c["db"]), _fmt(c["calc"]),
                                 _fmt(c["diff"]), c["how"]))

        checks.append(("M5", ) + check_coverage(results))
        tamper = check_tamper(db_path)
        checks.append(("M6", ) + tamper)
        checks.append(("M3", ) + check_review_completed(results))
        checks.append(("M4", ) + check_alarm_landed(conn, failed_runs))
    finally:
        conn.close()

    print(LINE)
    for name, ok, detail in checks:
        print("[%s] %s %s" % ("PASS" if ok else "FAIL", name, detail))

    if args.json:
        print(json.dumps({"checks": [
            {"id": n, "ok": bool(o), "detail": d} for n, o, d in checks],
            "runs": results,
            "data_findings": [r["run_id"] for r in failed_runs]},
            ensure_ascii=False, indent=2, default=str))

    n_fail = sum(1 for _, ok, _ in checks if not ok)
    print(RULE)
    print("汇总：共 %d 条判据，PASS %d，FAIL %d" % (
        len(checks), len(checks) - n_fail, n_fail))
    print("逐 run 复核：%d 个 run 比了 %d 项；数据发现 %d 条（超容差的 run）"
          % (len(checked_runs), n_compared, len(failed_runs)))
    print(RULE)
    print("降级项与已知限制：")
    print("  · 复核只认「库里存下来的值」：落库为 NULL 的项记为无对照物，不当通过。")
    print("  · 篡改演示在工作库副本上做，主库一个字节都不碰。")
    print("  · 本脚本零项目 import，九项独立重算；244 在本脚本内独立硬编码。")
    print("  · 自检判据 M1/M2/M3/M4/M5/M6/M7 查的是**工具健康**；")
    print("    超容差的 run 属**数据发现**，在自检上面单列一节报，退出码一并非零。")
    # 退出码：自检有 FAIL → 1；自检全过但有数据发现 → 也是 1（「不干净」就该非零，
    # 但不把两者混成同一条判据 —— 报告里分得清是工具坏了还是数据对不上）。
    if n_fail or failed_runs:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
