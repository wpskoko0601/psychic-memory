# -*- coding: utf-8 -*-
"""时序哨兵 · as-of 契约的公共守卫（第三批）。

契约（唯一事实，逐字原文就是下面的 `CONTRACT` 常量，另见
`docs/时序契约_as-of与T加1.md`；自检 T1 逐字比对两边）：

    **T日收盘出信号 → T+1开盘成交；任何决策只允许引用 ≤T 日（含）的数据**

本模块落地的是**后半句**（「任何决策只允许引用 ≤T 日（含）的数据」）——
因为它是「信息可见性」，能被机器硬断言。前半句是业务口径（执行时点），
红线要求一字不动，契约与现状的差异如实列在契约文档第三节。

本模块只做一件事：把上面第二句变成**可以被机器守住**的东西 ——
决策入口调一次 `ensure_decision_as_of(决策日, 所引用的行情日期, 位置)`，
只要引用到比决策日更晚的数据，立刻抛 `FutureDataError`。

守卫分**两层**（Q8，2026-10-16 定），两层的结论都留痕到 `timing_guard_log`：
  · 第一层 runtime —— `ensure_decision_as_of` / `ensure_bars_as_of`：
    决策入口调用，只比每只票**最后一根** K 线。快，不拖慢回测/模拟的常规开销；
    代价是对「最后一根 ≤T、中间夹了一根 T+1」的乱序输入会漏（见函数注释）。
  · 第二层 sweep —— `sweep_dates_as_of` / `sweep_bars_as_of` + 每日收盘巡检：
    **逐根全量**扫。慢，但那恰好补上第一层刻意留的洞。
「两层都留痕」不是口号 —— 没有留痕的检查，事后无法自证它跑过。

为什么这件事值得单独搞一个模块
------------------------------
「未来函数」是量化里最隐蔽的一类错：**代码不报错、数字全好看、而且好看得不真实**。
它不像崩溃那样吵，只会让回测成绩虚高。项目原本的防线在
`factor_lib.ensure_as_of()`（切 K 线那一刻拦），但那条防线只在「信号层自己切数据」
的路径上生效；回测引擎与模拟盘 runner 各自还有自己的决策入口，需要各自把门。

为什么 `FutureDataError` 定义在这里、而不是在因子库里
----------------------------------------------------
同一个错误要有**同一个异常类**。若因子库一个、守卫另一个，
调用方写 `except factor_lib.FutureDataError` 就会漏接守卫抛的那个 ——
这正是本项目最忌讳的「同一件事有两套」。
所以异常类定义在本模块，`factor_lib` 直接引用同一个对象（自检 T4 用
`fl.FutureDataError is tg.FutureDataError` 钉住）。
"""

from __future__ import annotations

import datetime as dt
import os
import sqlite3
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple
from quant.core import timefmt as _tf  # noqa: E402  时间戳唯一口径

# 契约原文（全项目唯一一份字符串）。docs/时序契约_as-of与T加1.md 里引用的就是这句，
# 自检 T1 会逐字比对，保证「文档写的」和「代码认的」是同一句话。
CONTRACT = "T日收盘出信号 → T+1开盘成交；任何决策只允许引用 ≤T 日（含）的数据"
CONTRACT_DOC_REL = "docs/时序契约_as-of与T加1.md"

# ---------------------------------------------------------------------------
# 两层守卫（Q8，2026-10-16 用户拍板）
# ---------------------------------------------------------------------------
#   第一层 · runtime —— 决策入口调用，只比每只票**最后一根** K 线。
#                        快，不拖慢回测/模拟的每日常规开销。
#   第二层 · sweep   —— 每日收盘**逐根全量**扫一遍。
#                        慢，但连「最后一根 ≤T、中间夹了一根 T+1」这种
#                        乱序夹带也抓得出来 —— 这正是第一层刻意留的洞。
# 两层的结论都写进 timing_guard_log（append-only），谁扫了什么、扫了多少根、
# 有没有问题都能事后查。没有留痕的检查等于没检查。
LAYER_RUNTIME = "runtime"
LAYER_SWEEP = "sweep"
LAYERS = (LAYER_RUNTIME, LAYER_SWEEP)

_HERE = Path(__file__).resolve().parent
LOG_SCHEMA_FILE = _HERE / "timing_schema.sql"
_UTC = dt.timezone.utc


class FutureDataError(Exception):
    """用了 as-of 之后的数据（未来函数）。这是硬错误，不允许被吞掉。"""


def ensure_decision_as_of(decision_date: str, quote_dates: Iterable[Optional[str]],
                          where: str = "决策") -> str:
    """决策入口的 as-of 硬断言：所引用行情数据最大日期 > 决策日 T 即抛错。

    decision_date：本次决策日（信号日 T），形如 '2026-09-30'
    quote_dates  ：本次决策**实际引用到**的行情数据各自的日期（可含 None，自动跳过）
    where        ：出问题时给看日志的人指路，写清是哪个入口
                   （例如「回测决策（backtest_core）」）。

    返回 decision_date 本身，方便写成
    `day = ensure_decision_as_of(day, dates, "...")` 这种链式调用。
    """
    t = str(decision_date)
    bad = sorted({str(d) for d in quote_dates if d and str(d) > t})
    if bad:
        raise FutureDataError(
            "%s 违反 as-of 契约：决策日 %s 引用了更晚的行情数据（%s）。"
            "契约原文：任何决策只允许引用 ≤T 日（含）的数据。"
            % (where, t, "、".join(bad[:5])))
    return t


def ensure_bars_as_of(decision_date: str,
                      bars_by_code: Dict[str, Sequence],
                      where: str = "决策") -> None:
    """同上，但输入是「代码 → K 线列表」。

    ⚠️ 只比较每只票**最后一根** K 线的日期，因此依赖「K 线按日期升序」这个前提
    —— 全项目取数路径（`quote_source` 各源 + 数据层）都是升序的。
    不逐根扫是为了不把回测的每日常规开销翻倍：回测本来就是
    「每天对全部票做一次切片」，再全量扫一遍日期会实打实地慢一倍。
    这个取舍写在这里，是为了让下一个人知道**它不是「检查了全部 K 线」**。
    """
    t = str(decision_date)
    bad = []
    for code, bars in (bars_by_code or {}).items():
        if not bars:
            continue
        last = getattr(bars[-1], "date", None)
        if last is not None and str(last) > t:
            bad.append("%s:%s" % (code, last))
    if bad:
        raise FutureDataError(
            "%s 违反 as-of 契约：决策日 %s 的行情里出现了更晚的 K 线（%s）。"
            "契约原文：任何决策只允许引用 ≤T 日（含）的数据。"
            % (where, t, "、".join(sorted(bad)[:5])))


# ---------------------------------------------------------------------------
# 第二层 · 每日收盘全量巡检
# ---------------------------------------------------------------------------
def sweep_dates_as_of(decision_date: str, quote_dates: Iterable[Optional[str]],
                      where: str = "巡检") -> Tuple[int, List[str]]:
    """**逐条全量**比对 —— 每日收盘巡检用。返回 (比对条数, 越界明细)。

    与 ensure_bars_as_of 的关键差别：那个只看每只票**最后一根** K 线，
    遇到「最后一根 ≤T、中间夹了一根 T+1」的乱序输入会漏；本函数每一根都看，不漏。

    **刻意不抛异常**：巡检要先把全部问题收集齐再一次性报，
    抛了就只能看到第一条，剩下的要再跑一次才看得见。判定与留痕交给调用方。
    """
    t = str(decision_date)
    n = 0
    bad: List[str] = []
    for d in quote_dates or ():
        if not d:
            continue
        n += 1
        if str(d) > t:
            bad.append("%s 的行情日期 %s > 决策日 %s" % (where, d, t))
    return n, bad


def sweep_bars_as_of(decision_date: str, bars_by_code: Dict[str, Sequence],
                     where: str = "巡检") -> Tuple[int, List[str]]:
    """同上，输入是「代码 → K 线列表」，**每一根都看**。返回 (比对根数, 越界明细)。"""
    t = str(decision_date)
    n = 0
    bad: List[str] = []
    for code, bars in (bars_by_code or {}).items():
        for b in bars or ():
            d = getattr(b, "date", None)
            if d is None:
                continue
            n += 1
            if str(d) > t:
                bad.append("%s 的 K 线 %s > 决策日 %s（%s）" % (code, d, t, where))
    return n, bad


# ---------------------------------------------------------------------------
# 留痕（append-only）：两层检查的结论都写这里
# ---------------------------------------------------------------------------
def init_log_schema(conn: sqlite3.Connection) -> str:
    """建留痕表（幂等）。返回实际使用的 SQL 文件路径。"""
    if not os.path.isfile(str(LOG_SCHEMA_FILE)):
        raise FileNotFoundError("找不到留痕建表 SQL：%s" % LOG_SCHEMA_FILE)
    with open(str(LOG_SCHEMA_FILE), encoding="utf-8") as fh:
        conn.executescript(fh.read())
    conn.commit()
    return str(LOG_SCHEMA_FILE)


def now_iso_utc() -> str:
    """时间戳（+08:00）。名字里的 utc 是历史遗留，见 quant.core.timefmt。"""
    return _tf.now_iso()


def log_check(conn: sqlite3.Connection, layer: str, scope: str, *,
              decision_days: int = 0, checked_bars: int = 0,
              violations: Optional[Sequence[str]] = None,
              detail: str = "") -> int:
    """写一条检查留痕，返回 seq。**唯一写入口** —— 本模块不提供任何改/删接口。

    layer：LAYER_RUNTIME（决策入口那次快扫）/ LAYER_SWEEP（每日收盘全量巡检）。
    """
    lay = str(layer or "").strip().lower()
    if lay not in LAYERS:
        raise ValueError("未登记的留痕层：%r（可用：%s）" % (layer, "、".join(LAYERS)))
    bad = [str(x) for x in (violations or ())]
    with conn:
        cur = conn.execute(
            "INSERT INTO timing_guard_log (ts, layer, scope, decision_days, "
            "checked_bars, passed, violations, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (now_iso_utc(), lay, str(scope), int(decision_days), int(checked_bars),
             1 if not bad else 0, len(bad),
             (detail or "") + ("" if not bad else "；越界：" + "；".join(bad[:5]))))
    return int(cur.lastrowid)


def recent_checks(conn: sqlite3.Connection, limit: int = 20) -> List[sqlite3.Row]:
    return list(conn.execute(
        "SELECT * FROM timing_guard_log ORDER BY seq DESC LIMIT ?", (int(limit),)))


def latest_by_layer(conn: sqlite3.Connection) -> Dict[str, sqlite3.Row]:
    """每层最近一次检查结论，形如 {'runtime': row, 'sweep': row}。"""
    out: Dict[str, sqlite3.Row] = {}
    for lay in LAYERS:
        row = conn.execute(
            "SELECT * FROM timing_guard_log WHERE layer = ? ORDER BY seq DESC LIMIT 1",
            (lay,)).fetchone()
        if row is not None:
            out[lay] = row
    return out
