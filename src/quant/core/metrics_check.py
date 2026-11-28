# -*- coding: utf-8 -*-
"""统一指标 · 复核守卫（把 scripts/verify_metrics.py 挂到各层 run 的收尾）。

它解决什么问题
--------------
第五批·批2 要求「每次回测 / 模拟 run 结束**自动**跑一次独立指标复核」。
复核脚本按规格放在 `scripts/verify_metrics.py`（项目根下、`src/` 之外），
而且它刻意**不 import 本项目任何模块**。那么「各层怎么把它调起来」就需要
有且只有一处来说明 —— 就是这里。

为什么用 importlib 按**文件路径**加载，而不是往 sys.path 里塞 `scripts/` 再 import
--------------------------------------------------------------------------------
1. 复核脚本保持「外挂」身份：它不属于项目包，也不该被当成包的一部分被 import；
2. 顺带避免 `verify_metrics` ↔ 各层模块之间的循环 import
   （复核脚本读库、各层写库，两边互不 import 最干净）；
3. `scripts/` 目录将来放别的运维脚本时，不会因为「同名模块」互相顶掉。

本模块只做两件事：**加载** 与 **兜底**。比对逻辑一律在复核脚本里。
"""

from __future__ import annotations

import os
import sqlite3
from typing import Optional

_HERE = os.path.dirname(os.path.abspath(__file__))          # .../src/quant/core
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
REVIEW_SCRIPT = os.path.join(PROJECT_ROOT, "scripts", "verify_metrics.py")

_MODULE = None


def review_module():
    """按文件路径加载复核脚本（只加载一次，之后复用）。

    加载失败会抛异常 —— 由 verify_run 兜住，不让它影响调用方的 run。
    """
    global _MODULE
    if _MODULE is None:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "qs_metrics_review_ext", REVIEW_SCRIPT)
        if spec is None or spec.loader is None:
            raise ImportError("复核脚本加载不了：%s" % REVIEW_SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _MODULE = mod
    return _MODULE


def verify_run(conn: sqlite3.Connection, layer: str, run_id: str,
               trade_date: Optional[str] = None, mark: bool = True) -> dict:
    """跑一次独立指标复核，返回结论字典（**永不抛异常**）。

    layer      ：'backtest' / 'simulation'（与复核脚本一致）。
    trade_date ：写监控记录时用的日期；不填则由脚本从 run 自己取。
    mark       ：超容差时是否写 `monitor_heartbeat(layer='metrics')`。

    返回的字典里 `ok=False` + `fail_count>0` 表示**比过了、没通过**；
    `error=True` 表示**复核工具自己没跑起来** —— 这两件事必须分开：
    工具坏了不等于这个 run 的数据错了，所以工具故障**不写监控**，
    免得把自己的 bug 伪装成数据异常。
    """
    try:
        mod = review_module()
        return mod.check_run(conn, layer, run_id, trade_date=trade_date,
                             mark=mark)
    except Exception as exc:                       # noqa: BLE001
        return {
            "run_id": str(run_id), "layer": str(layer), "ok": False,
            "error": True, "fail_count": 0, "compared": 0,
            "checked": [], "gaps": [],
            "detail": "独立复核未能运行（不写监控，属工具故障）：%s: %s"
                      % (type(exc).__name__, exc),
        }


def verify_series(daily_returns, weights, expect, *, label: str = "canonical") -> dict:
    """对**任意一条** (日收益, 仓位) 序列跑独立复核，不碰库。

    为什么要这个入口（任务卡 102 活2）
    ----------------------------------
    `verify_run` 是「按 run_id 从库里把九项读出来比」的口径，绑死在
    signal_backtest_run / simulation_run 两张表上。而归一后的 canonical 回测
    是**内存里出结果、不一定落库**，所以需要一个「拿序列就比」的入口。

    比对逻辑仍然全在 scripts/verify_metrics.py 里（recompute + compare +
    容差表），本函数只负责搬运：绝不在这里重写一遍公式。

    `expect` 是待复核的那份指标字典（键同 metrics.ITEMS_BACKTEST 的右侧）。

    返回结构与 verify_run 一致：{ok, fail_count, compared, detail, gaps, error}。
    """
    try:
        mod = review_module()
        got = mod.recompute(list(daily_returns), list(weights))
        gaps, fails, compared = [], [], 0
        for stored_key, calc_key, cn in mod.ITEMS_BACKTEST:
            if stored_key not in expect:
                gaps.append("%s(%s)：待复核结果里没有这一项" % (cn, stored_key))
                continue
            compared += 1
            ok, diff, tol, how = mod.compare(stored_key, expect.get(stored_key),
                                             got.get(calc_key))
            if not ok:
                fails.append("%s：记录=%r 复算=%r 偏差=%.3e（%s）"
                             % (cn, expect.get(stored_key), got.get(calc_key), diff, how))
        ok_all = (not fails) and (not gaps)
        return {
            "layer": label, "ok": ok_all, "error": False,
            "compared": compared, "fail_count": len(fails),
            "failed": fails, "gaps": gaps, "recomputed": got,
            "detail": ("%d 项全部在容差内（独立实现：scripts/verify_metrics.py）" % compared
                       if ok_all else "；".join((fails + gaps)[:3])),
        }
    except Exception as exc:                       # noqa: BLE001
        return {
            "layer": label, "ok": False, "error": True,
            "compared": 0, "fail_count": 0, "failed": [], "gaps": [],
            "detail": "独立复核未能运行（工具故障，不算数据异常）：%s: %s"
                      % (type(exc).__name__, exc),
        }


def review_summary_line(result: Optional[dict]) -> str:
    """把结论压成一行，给 CLI 打印用。"""
    if not result:
        return "独立指标复核：未运行"
    if result.get("error"):
        return "独立指标复核：⚠️ %s" % result.get("detail", "工具故障")
    if result.get("skipped"):
        return "独立指标复核：跳过（%s）" % result.get("detail", "")
    if result.get("ok"):
        return "独立指标复核：✅ %d 项在容差内（%s）" % (
            result.get("compared", 0), result.get("detail", ""))
    return "独立指标复核：❌ %s" % result.get("detail", "有项超容差")


def cmd_selfcheck(args=None) -> int:
    """qs.py metrics-selfcheck —— 跑同一份复核脚本的 main()（Q13）。"""
    try:
        mod = review_module()
    except Exception as exc:                       # noqa: BLE001
        print("[严重] 复核脚本加载不了：%s: %s" % (type(exc).__name__, exc))
        return 3
    argv = []
    db = getattr(args, "db", None) if args is not None else None
    layer = getattr(args, "layer", None) if args is not None else None
    run_id = getattr(args, "run", None) if args is not None else None
    limit = getattr(args, "limit", None) if args is not None else None
    if db:
        argv += ["--db", str(db)]
    if layer:
        argv += ["--layer", str(layer)]
    if run_id:
        argv += ["--run", str(run_id)]
    if limit:
        argv += ["--limit", str(limit)]
    return int(mod.main(argv))
