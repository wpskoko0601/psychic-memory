# -*- coding: utf-8 -*-
"""第一步「数据地基」复核守卫（ground-check-0.1.0，2026-10-25）。

它解决什么问题
--------------
甲方第一步四项地基（PIT 成分 / 一致复权 / 市值日频 / 行业分类）是
**所有后续结论的地基**。地基出错 ⇒ 上面的因子评价、组合、终审全部作废。

所以地基必须有一份**独立实现**的自检：
  · 不 import 地基模块本身（防「两处一起错」）；
  · 判据必须**可能变红**（每次运行都真构造一次违规并确认报出）。

复核逻辑全在 `scripts/verify_ground.py`（与 `verify_metrics.py` 同范式：
放在 scripts/ 下、刻意不 import 项目模块、可被纯 math 复算）。
本模块只做两件事：**加载** 与 **兜底**。

为什么用 importlib 按文件路径加载
-------------------------------
1. 复核脚本保持「外挂」身份，不属于项目包；
2. 避免 `verify_ground` ↔ 数据层模块之间的循环 import；
3. `scripts/` 放别的运维脚本时不会同名互顶。
"""

from __future__ import annotations

import os
import subprocess
import sys
from typing import List, Optional

_HERE = os.path.dirname(os.path.abspath(__file__))          # .../src/quant/core
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE)))
REVIEW_SCRIPT = os.path.join(PROJECT_ROOT, "scripts", "verify_ground.py")

_MODULE = None


def review_module():
    """按文件路径加载复核脚本（只加载一次，之后复用）。"""
    global _MODULE
    if _MODULE is None:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "qs_ground_review_ext", REVIEW_SCRIPT)
        if spec is None or spec.loader is None:
            raise ImportError("复核脚本加载不了：%s" % REVIEW_SCRIPT)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _MODULE = mod
    return _MODULE


def run_selfcheck(root: Optional[str] = None) -> dict:
    """跑一次地基自检，返回结论字典（**永不抛异常**）。

    返回结构：{ok, error, fail_count, total, rows, detail}
    · ok=False + error=False ⇒ 跑完了、有判据没过（数据问题）
    · error=True                  ⇒ 工具自己没跑起来（产物缺失等），
                                     **不写监控告警**（工具故障 ≠ 数据异常）
    """
    try:
        mod = review_module()
        ck = mod.Checker()
        import csv as _csv
        import json as _json

        r = root or PROJECT_ROOT
        pit_path = os.path.join(r, "data", "pit_universe.json")
        mv_path = os.path.join(r, "data", "neutralize", "mv_history.csv")
        ind_path = os.path.join(r, "data", "neutralize", "industry_map.csv")
        qs_path = os.path.join(r, "src", "quant", "signals", "quote_source.py")
        pool_path = os.path.join(r, "data", "hs300_components.csv")

        missing = [p for p in (pit_path, mv_path, ind_path, qs_path)
                   if not os.path.exists(p)]
        if missing:
            return {"ok": False, "error": True, "fail_count": 0, "total": 0,
                    "rows": [],
                    "detail": "产物缺失（工具故障，不写监控告警）：%s"
                              % "、".join(os.path.basename(p) for p in missing)}

        pool = []
        if os.path.exists(pool_path):
            with open(pool_path, encoding="utf-8", newline="") as f:
                for row in _csv.DictReader(f):
                    c = str(row.get("code", "")).strip().zfill(6)
                    if c:
                        pool.append(c)
        pool = sorted(set(pool))

        with open(pit_path, encoding="utf-8") as f:
            pit = _json.load(f)
        with open(mv_path, encoding="utf-8", newline="") as f:
            mv_rows = list(_csv.DictReader(f))
        with open(ind_path, encoding="utf-8", newline="") as f:
            ind_rows = list(_csv.DictReader(f))

        ck.check("G0.0", bool(pool), "标的池 %d 只" % len(pool))
        mod.check_pit(ck, pit)
        mod.check_adjust(ck, qs_path, r)
        mod.check_mv(ck, mv_rows, pool)
        mod.check_industry(ck, ind_rows, mv_rows, pool)
        mod.adversarial(ck, r, pool)

        failed = [cid for cid, ok, _d in ck.rows if not ok]
        return {
            "ok": not failed, "error": False,
            "fail_count": len(failed), "total": len(ck.rows),
            "failed": failed,
            "rows": [{"id": cid, "ok": ok, "detail": d} for cid, ok, d in ck.rows],
            "detail": ("%d 条判据全过" % len(ck.rows) if not failed
                       else "未过 %d 条：%s" % (len(failed), "、".join(failed))),
        }
    except Exception as exc:                       # noqa: BLE001
        return {"ok": False, "error": True, "fail_count": 0, "total": 0,
                "rows": [], "failed": [],
                "detail": "地基自检未能运行（工具故障，不算数据异常）：%s: %s"
                          % (type(exc).__name__, exc)}


def summary_line(result: dict) -> str:
    """把结论压成一行，给 CLI 打印用。"""
    if not result:
        return "数据地基自检：未运行"
    if result.get("error"):
        return "数据地基自检：⚠️ %s" % result.get("detail", "工具故障")
    if result.get("ok"):
        return "数据地基自检：✅ %s" % result.get("detail", "")
    return "数据地基自检：❌ %s" % result.get("detail", "有判据未过")


def cmd_ground_selfcheck(args=None) -> int:
    """qs.py ground-selfcheck —— 跑同一份复核脚本的 main()。"""
    try:
        mod = review_module()
    except Exception as exc:                       # noqa: BLE001
        print("[严重] 复核脚本加载不了：%s: %s" % (type(exc).__name__, exc))
        return 3
    argv: List[str] = []
    root = getattr(args, "root", None) if args is not None else None
    if root:
        argv += ["--root", str(root)]
    return int(mod.main(argv))
