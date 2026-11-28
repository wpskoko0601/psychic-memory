# -*- coding: utf-8 -*-
"""canonical 回测层 · 命令行（任务卡 102）。

三个子命令，全部登记在 `quant/cli/registry.py`（唯一登记处）：

    qs.py backtest-canonical   跑一次 canonical 回测（可带 --compare 出两引擎对账表）
    qs.py canonical-selfcheck  跑 C1~C12 自检
    qs.py redline-gate         对外产物过红线（--demo 构造违规产物证明门禁有效）
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from argparse import Namespace

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(_HERE))).replace("/", os.sep)
for p in (os.path.join(ROOT, "src"), _HERE, os.path.join(ROOT, "src", "quant", "audit")):
    if p not in sys.path:
        sys.path.insert(0, p)

import canonical_backtest as cb            # noqa: E402
from quant.core import holdout_guard as hg  # noqa: E402
from quant.core import redline_gate as rgate  # noqa: E402

LINE = "-" * 78


def _args(args) -> Namespace:
    """兼容 Namespace 与 argv（registry 两条路径都走同一个函数）。"""
    if isinstance(args, Namespace):
        return args
    ap = argparse.ArgumentParser(prog="qs.py backtest-canonical")
    ap.add_argument("--code", default=None)
    ap.add_argument("--start", default=None)
    ap.add_argument("--end", default=None)
    ap.add_argument("--purpose", default=hg.PURPOSE_DESIGN)
    ap.add_argument("--compare", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--no-ledger", action="store_true")
    return ap.parse_args(list(args or []))


def cmd_backtest_canonical(args=None) -> int:
    a = _args(args)
    code = str(a.code or "600519")
    purpose = str(a.purpose or hg.PURPOSE_DESIGN)
    if a.end:
        end = str(a.end)
    elif purpose == hg.PURPOSE_HOLDOUT:
        end = hg.holdout_end()
        if end == "—":
            print("[回测] 取不到最新交易日，请显式给 --end")
            return 2
    else:
        end = hg.DESIGN_END
    print("取数：%s · %s ~ %s · 用途 %s" % (code, a.start or "(自动)", end, purpose))
    got = cb.load_bars(code, a.start or "2023-01-01", end, purpose=purpose)
    bars = got["bars"]
    if not bars:
        print("[回测] 取不到行情：%s" % ("、".join(got["failures"][:3]) or "无数据"))
        return 2
    res = cb.run_backtest(bars, None, code=code, start_date=a.start, end_date=end,
                          purpose=purpose, ledger=not a.no_ledger)
    if a.json:
        print(json.dumps(res.to_dict(), ensure_ascii=False, indent=2))
        return 0 if res.check.get("ok") else 1
    print(res.brief())
    if got.get("adj_note"):
        print("  %s" % got["adj_note"])
    print("  引擎 %s · sha1 %s" % (cb.CANONICAL_ENGINE, res.engine_sha1))
    print("  独立复算：%s" % ("PASS %d 项" % res.check["compared"] if res.check.get("ok")
                              else "FAIL · %s" % res.check.get("detail")))
    print("  账本 %d 条 · 报告 %s" % (res.ledger.get("events", 0),
                                     os.path.relpath(res.report_path, ROOT) if res.report_path else "—"))
    if a.compare:
        rep = cb.compare_engines(bars, code=code, purpose=purpose)
        print()
        print(cb.render_compare(rep))
    return 0 if res.check.get("ok") else 1


def cmd_canonical_selfcheck(args=None) -> int:
    if isinstance(args, Namespace):
        argv = []
        for k in ("run_dir", "report"):
            v = getattr(args, k, None)
            if v:
                argv += ["--" + k.replace("_", "-"), str(v)]
    else:
        argv = list(args or [])
    from quant.signals import verify_canonical as vc
    return int(vc.main(argv))


def cmd_redline_gate(args=None) -> int:
    if isinstance(args, Namespace):
        raw = getattr(args, "path", None) or []
        paths = [raw] if isinstance(raw, str) else list(raw)
        demo = bool(getattr(args, "demo", False))
    else:
        ap = argparse.ArgumentParser(prog="qs.py redline-gate")
        ap.add_argument("--path", action="append", default=[])
        ap.add_argument("--demo", action="store_true")
        a = ap.parse_args(list(args or []))
        paths, demo = list(a.path), a.demo

    targets = paths or rgate.default_products()
    print("红线门禁 %s · 规则来自 %s" % (rgate.REDLINE_GATE_VERSION, rgate.scanner_path()))
    rep = rgate.check_paths(targets)
    for p in targets:
        exists = "存在" if os.path.isfile(str(p)) else "缺失"
        print("  · %s（%s）" % (os.path.relpath(str(p), ROOT), exists))
    print(LINE)
    for r in rep["results"]:
        if r["pass"]:
            continue
        print("[FAIL] %s %s · %s" % (r["id"], r["desc"], r["file"]))
        for h in r["hits"][:2]:
            print("       %s" % h)
    print(rgate.summary_line(rep))
    rc = 0 if rep["ok"] else 1

    if demo:
        print(LINE)
        print("构造违规产物演示（写进临时目录，不碰仓内文件）：")
        tmp = os.path.join(ROOT, "_cache", "_redline_demo", "violating.md")
        try:
            rgate.write_guarded(tmp, rgate.demo_violation_text(), what="构造违规产物")
            print("[严重] 违规产物竟然写盘成功 —— 门禁失效")
            rc = 1
        except rgate.RedlineViolation as exc:
            print(exc)
            print("文件是否存在：%s（应为 False）" % os.path.exists(tmp))
            print("→ 门禁有效：违规内容写不进盘。")
    return rc
