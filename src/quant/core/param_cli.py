# -*- coding: utf-8 -*-
"""参数管控 · 命令行入口（第六批）。

    python qs.py params                      # 看 11 个受管控参数的当前值 / 人话 / 与基线是否一致
    python qs.py params --action status      # 同上（显式写法）
    python qs.py params --action guard       # 手动过一遍运行时守卫（等价于信号/回测/模拟开跑前那一步）
    python qs.py params --action history     # 看账本里的参数事件（谁、什么时候、改了什么、为什么）
    python qs.py params --action apply --param position_cap --old 0.1 --new 0.2 \
        --reason "滑点建模后重估单票风险预算" --by "咕叽"

apply 是**唯一**合法改值路径：校验旧值 → 写 config.yaml → 刷基线 → 记 audit_event。
其它任何改法都会被运行时守卫拦下（留痕 + 拒绝运行）。
"""

from __future__ import annotations

import argparse
import json
from typing import Any

from quant.core import param_guard as pg


def _typed(spec, raw: str):
    """命令行传进来的都是字符串，按参数类型转一下（转不了由 param_guard 报错）。"""
    text = str(raw).strip()
    if spec.kind == "int":
        return int(float(text))
    if spec.kind == "float":
        return float(text)
    if spec.kind == "bool":
        low = text.lower()
        if low in ("true", "1", "yes", "on"):
            return True
        if low in ("false", "0", "no", "off"):
            return False
        raise pg.ParamError("布尔参数只认 true/false，收到 %r" % raw)
    return text


def _print_status(st: dict) -> None:
    state_text = {
        "pass": "一致（守卫会放行）",
        "drift": "不一致（守卫会拒绝运行）",
        "baseline_tampered": "基线可疑（基线表与账本对不上）",
        "no_baseline": "尚无基线（下次运行会自动建立）",
        "need_extend": "待登记扩容（白名单新增了参数，下次运行会自动登记）",
    }.get(st["state"], st["state"])
    print("参数管控 · 受管控 %d 项" % len(st["items"]))
    print("-" * 78)
    print("%-16s %-12s %-10s %s" % ("参数", "当前值", "可改", "含义"))
    for it in st["items"]:
        val = it["value"]
        if isinstance(val, dict):
            on = [k for k, v in val.items() if v]
            val = "开:" + ("/".join(on) if on else "无")
        elif it["param"] == "slippage_model":
            from quant.core import slippage as _slip
            val = ("%.1fbp" % float(_slip.parse(val)["bps"]))
        print("%-16s %-12s %-10s %s" % (it["param"], val,
                                        "是" if it["writable"] else "否（契约型）",
                                        it["text"]))
    print("-" * 78)
    print("当前指纹 : %s" % st["fingerprint"])
    print("基线指纹 : %s" % (st["baseline"] or "（还没有基线，下次运行会自动建立）"))
    print("账本指纹 : %s（seq=%s）" % (st["ledger_fingerprint"] or "-", st["ledger_seq"] or "-"))
    print("状态     : %s" % state_text)
    for d in st["diff"]:
        print("  差异：%-16s 基线 %r → 当前 %r" % (d["param"], d["baseline"], d["current"]))


def cmd_params(args: argparse.Namespace) -> int:
    action = str(getattr(args, "action", None) or "status").strip().lower()
    db = getattr(args, "db", None)
    cfg_path = getattr(args, "config", None)
    want_json = bool(getattr(args, "json", False))

    if action in ("status", "s", "show", ""):
        st = pg.status(cfg_path=cfg_path, db=db)
        if want_json:
            print(json.dumps(st, ensure_ascii=False, indent=2))
        else:
            _print_status(st)
        return 0

    if action in ("history", "h", "log"):
        rows = pg.history(limit=int(getattr(args, "limit", None) or 20), db=db)
        if want_json:
            print(json.dumps(rows, ensure_ascii=False, indent=2))
            return 0
        if not rows:
            print("账本里还没有参数事件（没人改过参数，也没建立过基线）。")
            return 0
        for r in rows:
            act = r.get("action")
            if act == "apply":
                print("seq=%d %s 改动 %s（%s）：%r → %r   [by %s] %s"
                      % (r["seq"], r["ts"], r.get("param"), r.get("zh"),
                         r.get("old"), r.get("new"), r.get("by"), r.get("reason")))
            elif act == "drift":
                print("seq=%d %s ⚠ 越权改动被拦：%s   [by %s]"
                      % (r["seq"], r["ts"], r.get("reason"), r.get("by")))
            elif act == "baseline_extend":
                print("seq=%d %s ＋白名单扩容：+%s   [by %s] %s"
                      % (r["seq"], r["ts"], "、".join(r.get("added") or []),
                         r.get("by"), r.get("reason")))
            elif act == "baseline_tampered":
                print("seq=%d %s ⚠ 基线被篡改：%s   [by %s]"
                      % (r["seq"], r["ts"], r.get("reason"), r.get("by")))
            else:
                print("seq=%d %s %s 指纹 %s   [by %s]"
                      % (r["seq"], r["ts"], act, r.get("fingerprint_after"), r.get("by")))
        return 0

    if action in ("guard", "g", "check"):
        try:
            res = pg.guard_params("cli", cfg_path=cfg_path, db=db)
        except pg.ParamError as exc:
            print("参数守卫：拒绝（%s）" % type(exc).__name__)
            print("  %s" % exc)
            return 2
        print("参数守卫：通过（%s），指纹 %s，%d 项与基线一致"
              % (res["status"], res["fingerprint"], res["params"]))
        return 0

    if action in ("apply", "upgrade", "set"):
        name = getattr(args, "param", None)
        old_raw = getattr(args, "old", None)
        new_raw = getattr(args, "new", None)
        if not name or old_raw is None or new_raw is None:
            print("apply 需要 --param / --old / --new / --reason / --by 五项齐全。")
            return 2
        try:
            spec = pg.spec_of(name)
            res = pg.apply_upgrade(spec.name, _typed(spec, old_raw), _typed(spec, new_raw),
                                   getattr(args, "reason", None), getattr(args, "by", None),
                                   cfg_path=cfg_path, db=db)
        except pg.ParamError as exc:
            print("参数变更被拒：%s" % exc)
            return 2
        print("参数已变更并留痕：%s（%s）%r → %r"
              % (res["param"], res["zh"], res["old"], res["new"]))
        print("  含义    : %s" % res["text"])
        print("  指纹    : %s → %s" % (res["fingerprint_before"], res["fingerprint_after"]))
        print("  审计    : audit_event seq=%d（event_type=PARAM_CHANGE）" % res["audit_seq"])
        print("  登记人  : %s；理由：%s" % (res["by"], res["reason"]))
        return 0

    print("未知 action：%r（可用 status / guard / history / apply）" % action)
    return 2
