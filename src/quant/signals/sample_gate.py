# -*- coding: utf-8 -*-
"""胜率门控（sample-gate-0.1.0，2026-10-26 巡检 #48「前向台账只有 1 天」）。

一句话：**样本不够的时候，宁可不给数字，也不要给一个会被当成结论的数字。**

要治的病
--------
前向台账目前只有 1 个采集日（collect=1 / settled=0 / open=1 / 5 只）。
1 天 5 只票算出来的"胜率 60%"，在页面上和"跑了三年 800 笔的胜率 60%"
长得**完全一样**：都是"胜率 60%"。人的眼睛不会去数分母，只会记住那个百分数。

而这不是笔误，是结构性的：项目里所有胜率都是从"当时有多少笔"直接除出来的，
没有任何一处检查"这个分母配不配给出一句话的结论"。

门控规则（唯一一处，别处不许另写阈值）
    n >= 30   可以给胜率，正常展示
    0 < n < 30  给数字但必须紧贴"样本 n，不足 30，只能当探索"
    n == 0    不给胜率，明说"还没有已结算样本"

为什么是 30
-----------
与 `backtest_core.MIN_SAMPLES_FOR_CONCLUSION` 同一个数，刻意复用而不是另定：
两处阈值一旦不同，就会出现"回测说样本不足、界面照样给胜率"的荒唐事。
"""

from __future__ import annotations

from typing import Any, Dict, Optional

SAMPLE_GATE_VERSION = "sample-gate-0.1.0"

# 与 backtest_core.MIN_SAMPLES_FOR_CONCLUSION 保持一致（改一处必须改两处 → 判据 E24 会查）
MIN_N = 30

LEVEL_OK = "ok"           # 样本够
LEVEL_THIN = "thin"       # 有样本但不够
LEVEL_NONE = "none"       # 没样本


def gate(n: Any) -> Dict[str, Any]:
    """按样本数判定这一组比例能不能当结论。"""
    try:
        k = int(n or 0)
    except (TypeError, ValueError):
        k = 0
    if k >= MIN_N:
        return {"n": k, "min": MIN_N, "level": LEVEL_OK,
                "showRate": True, "suffix": "",
                "note": "样本 %d ≥ %d，比例可作结论" % (k, MIN_N)}
    if k > 0:
        return {"n": k, "min": MIN_N, "level": LEVEL_THIN,
                "showRate": True, "suffix": "（样本 %d，不足 %d，只能当探索）" % (k, MIN_N),
                "note": ("样本只有 %d 个，胜率高一点低一点都可能是运气 —— "
                         "不许据此调参、也不许写进结论" % k)}
    return {"n": 0, "min": MIN_N, "level": LEVEL_NONE,
            "showRate": False, "suffix": "（还没有已结算样本，不给比例）",
            "note": "一个已结算样本都没有：任何比例都无定义，不是 0%"}


def rate(n: Any, hit: Any, digits: int = 1) -> Dict[str, Any]:
    """算胜率并附门控。样本不够时 `conclusive` 为 False。"""
    g = gate(n)
    try:
        k = int(n or 0)
        h = int(hit or 0)
    except (TypeError, ValueError):
        k, h = 0, 0
    if k <= 0:
        return dict(g, rate=None, text="—" + g["suffix"], conclusive=False)
    pct = h / float(k) * 100.0
    text = "%.*f%%%s" % (digits, pct, g["suffix"])
    return dict(g, rate=pct / 100.0, text=text, conclusive=(g["level"] == LEVEL_OK))


def line(n: Any, hit: Any, label: str = "胜率") -> str:
    """一行字，直接打进报告 / CLI。"""
    r = rate(n, hit)
    return "%s %s" % (label, r["text"])


def describe() -> str:
    return ("%s · 样本 %d 起才给结论；不足 %d 时数字后面必须紧贴「只能当探索」"
            % (SAMPLE_GATE_VERSION, MIN_N, MIN_N))
