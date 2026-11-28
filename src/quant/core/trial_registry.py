# -*- coding: utf-8 -*-
"""试验次数注册表（trial-registry-0.1.0，2026-10-26 巡检 #10「三个 m 同时存在」）。

一句话：**"m" 不是一个数，是每个试验家族各自的一个数 —— 谁要 m 必须说清是哪个家族。**

要治的病
--------
"多重比较校正"要除以 m（试过多少次）。但项目里同时躺着三个 m：

    20    `TRIAL-LEDGER.md` 累计 —— **参数网格**跑了 20 个组合
    118   `FACTOR-TRIAL-LEDGER.meta.json` —— **因子方向**验了 118 次（25 个因子）
    118   `ui/src/data/trialM.ts` 快照 —— 上面那个的副本
           （体检报告还写着「meta m=118 · 账本 m=118 · 前端 m=118」，
            看起来三处一致，其实是**同一个家族的三个副本**，不是三个家族对齐）

危险在哪：拿 118 去做参数网格的 Bonferroni 门槛，会把 α 压到 0.05/118 而不是
0.05/20 —— 门槛严了近 **6 倍**，本来显著的结论会被判成不显著；反过来拿 20 去
校正 118 次因子试验，门槛松了近 6 倍，纯噪声能过。两个方向都不报错。

所以「m 只有一个」这个目标本身是错的。正确的是：**m 只有一个来源、按家族分开，
每个家族只有一个权威值**。这个模块就是那个来源。

家族怎么划
----------
按「一次独立决策用掉了多少个候选」划。同一家族内的试验会互相偷显著性；
跨家族不会 —— 因子方向验 118 次，不会让参数网格的 20 个组合更容易显得好。

    params   参数网格（top_n / hold_days / 成本 / 分位带 …）
    factors  因子方向与显著性
    pools    池化对比（new vs old 方向）—— **目前没有账本，m 未知**

没有账本就报 None，不编数。`m` 未知时 `bonferroni_alpha()` 会拒绝给门槛，
而不是悄悄按 1 处理（按 1 = 不校正 = 假装没试过）。
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

TRIAL_REGISTRY_VERSION = "trial-registry-0.1.0"

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))


@dataclass
class FamilySource:
    """一个试验家族的 m 从哪来、怎么读。"""
    family: str
    title: str
    source_file: str                 # 相对仓库根
    kind: str                        # grid_ledger / factor_meta / none
    note: str = ""


# 家族表本身是**唯一**的家族定义。加家族就在这加一行，别在别处另开一套。
FAMILIES: tuple = (
    FamilySource(
        "params", "参数网格",
        "TRIAL-LEDGER.md", "grid_ledger",
        "每跑一次网格追加一行「组合数」，m = 各行组合数之和"),
    FamilySource(
        "factors", "因子方向",
        "FACTOR-TRIAL-LEDGER.meta.json", "factor_meta",
        "由 scripts/trial-ledger.mjs 从 FACTOR-REGISTRY.md 解析落盘，m = meta.m"),
    FamilySource(
        "pools", "池化对比",
        "", "none",
        "尚无账本 —— m 未知，任何按此家族校正的门槛都不该被采信"),
)


def _path(rel: str) -> str:
    return os.path.join(_ROOT, rel)


# ---------------------------------------------------------------------------
# 各家族的 m（只读源头，不在本模块重算）
# ---------------------------------------------------------------------------
def params_m() -> Dict[str, Any]:
    """参数网格累计组合数 —— 直接复用 grid.trial_count()，不重写解析。"""
    try:
        from quant.grid import TRIAL_LEDGER_PATH, trial_count
    except Exception as exc:                       # noqa: BLE001
        return {"m": None, "note": "读不到 quant.grid：%s" % exc}
    try:
        m = int(trial_count(TRIAL_LEDGER_PATH))
    except Exception as exc:                       # noqa: BLE001
        return {"m": None, "note": "trial_count 失败：%s" % exc}
    return {"m": m, "file": os.path.relpath(TRIAL_LEDGER_PATH, _ROOT).replace("\\", "/"),
            "note": "TRIAL-LEDGER.md 各行「组合数」之和"}


def factors_m() -> Dict[str, Any]:
    """因子方向的 m —— 读 meta.json 的 m，不自己数章节。"""
    p = _path("FACTOR-TRIAL-LEDGER.meta.json")
    if not os.path.isfile(p):
        return {"m": None, "note": "FACTOR-TRIAL-LEDGER.meta.json 不存在（先跑 node scripts/trial-ledger.mjs）"}
    try:
        with open(p, "rb") as f:
            j = json.loads(f.read().decode("utf-8", "replace"))
    except (OSError, ValueError) as exc:
        return {"m": None, "note": "meta.json 解析失败：%s" % exc}
    m = j.get("m")
    by = j.get("byFactor") or []
    # 自洽：byFactor 的 m 之和必须等于 m。不等说明账本本身算错了 ——
    # 这种情况要报出来，不能挑一个"看起来对"的用。
    try:
        s = sum(int(x.get("m") or 0) for x in by)
    except (TypeError, ValueError):
        s = None
    return {"m": int(m) if m is not None else None,
            "asOf": j.get("registryAsOf"),
            "factors": len(by),
            "sumOfByFactor": s,
            "consistent": (s == int(m)) if (s is not None and m is not None) else None,
            "file": "FACTOR-TRIAL-LEDGER.meta.json",
            "note": "meta.m；byFactor 求和%s" % ("一致" if s == m else "不一致（账本自身有问题）")}


_READERS = {"params": params_m, "factors": factors_m}


def build() -> Dict[str, Any]:
    """生成注册表快照（内存对象）。"""
    fams: Dict[str, Any] = {}
    for f in FAMILIES:
        if f.kind == "none":
            fams[f.family] = {"family": f.family, "title": f.title, "m": None,
                              "source": "", "note": f.note, "known": False}
            continue
        reader = _READERS.get(f.family)
        info = reader() if reader else {"m": None, "note": "没有读取器"}
        info.update({"family": f.family, "title": f.title,
                     "source": f.source_file, "known": info.get("m") is not None})
        fams[f.family] = info

    # 跨家族"总量"是个**没有意义**的数，只在需要跟外部对账时给个参考，
    # 且必须标 must_not_use_for_correction —— 免得有人拿它当 m。
    known = [v["m"] for v in fams.values() if v.get("known")]
    return {
        "version": TRIAL_REGISTRY_VERSION,
        "families": fams,
        "sumOfKnown": sum(known) if known else None,
        "mustNotUse": "sumOfKnown 只用于跟外部对账，**不是**任何一族的校正基数",
        "note": ("m 按家族分开：参数网格 %s、因子方向 %s。"
                 "拿错家族去校正，门槛会偏 6 倍左右且不报错。"
                 % (fams.get("params", {}).get("m"), fams.get("factors", {}).get("m"))),
    }


def counts() -> Dict[str, Optional[int]]:
    """只要数字：{家族: m 或 None}。"""
    return {k: v.get("m") for k, v in build()["families"].items()}


def for_family(family: str) -> Optional[int]:
    """某个家族的 m。家族不存在 / 没有账本 → None（**不返回 0，也不返回 1**）。"""
    fam = build()["families"].get(str(family))
    return fam.get("m") if fam else None


def bonferroni_alpha(family: str, alpha: float = 0.05) -> Dict[str, Any]:
    """按**指定家族**的 m 做 Bonferroni 校正，返回门槛与依据。

    m 未知 → 直接拒绝（抛 ValueError），不退回"不校正"。
    为什么：不校正和"校正过"在报告里长得一样，一旦静默退化就再也查不出来。
    """
    m = for_family(family)
    if m is None:
        raise ValueError(
            "家族 %r 的试验次数 m 未知（没有账本）—— 不能凭空做多重比较校正。\n"
            "  要么先把这个家族的试验记进账本，要么在报告里写明「未做多重比较校正」。"
            % family)
    m = max(1, int(m))
    return {"family": family, "m": m, "alpha": float(alpha),
            "threshold": float(alpha) / m,
            "note": "Bonferroni：α/m = %g/%d" % (float(alpha), m)}


def write_json(path: Optional[str] = None) -> str:
    """落 data/trial_registry.json（审计/体检/前端都读它，不各自算）。"""
    import datetime as _dt

    from quant.core import timefmt as _tf

    out = path or _path(os.path.join("data", "trial_registry.json"))
    reg = build()
    reg["generatedAt"] = _tf.now_iso()
    text = json.dumps(reg, ensure_ascii=False, indent=2)
    with open(out, "w", encoding="utf-8") as f:
        f.write(text + "\n")
    _ = _dt
    return out


def _main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(
        prog="python -m quant.core.trial_registry",
        description="试验次数注册表（%s）：m 按家族分开，单一来源" % TRIAL_REGISTRY_VERSION)
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--write", action="store_true", help="落 data/trial_registry.json")
    ap.add_argument("--family", default="", help="只看某个家族，并给它的 Bonferroni 门槛")
    a = ap.parse_args(argv)

    if a.write:
        print("已写入", write_json())
    reg = build()
    if a.family:
        print(json.dumps(bonferroni_alpha(a.family), ensure_ascii=False, indent=2))
        return 0
    if a.json:
        print(json.dumps(reg, ensure_ascii=False, indent=2))
        return 0
    for k, v in reg["families"].items():
        print("  %-8s %-6s m=%-6s  %s" % (k, v.get("title", ""),
                                          v.get("m") if v.get("known") else "未知",
                                          v.get("note", "")[:60]))
    print("  " + reg["note"])
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
