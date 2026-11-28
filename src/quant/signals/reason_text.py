# -*- coding: utf-8 -*-
"""信号层 · 入选理由。

要求：理由是人话短句，而且必须跟因子值对得上——所以每一句里出现的因子
都带上它当时的数值（保留两位小数），不写「表现良好」这类空话。

检验方式见 verify_signals.py 的 S9：把理由里的数字抠出来，跟因子表里的值核对。
"""

from __future__ import annotations

from typing import Dict, List, Optional


def fmt_value(value: Optional[float], unit: str) -> str:
    """把因子值写成给人看的字符串。百分数带正负号，倍数保留两位。"""
    if value is None:
        return "-"
    if unit == "pct":
        return "%+.2f%%" % float(value)
    return "%.2f" % float(value)


def build_reason(spec_of, params_of, values: Dict[str, Optional[float]],
                 hit_names: List[str], laggard_name: Optional[str],
                 tradable: bool, untradable_reason: str,
                 display_of=None, top_name: Optional[str] = None) -> str:
    """生成一句中文入选理由。

    spec_of(name) -> FactorSpec；params_of(name) -> 该因子的实际参数；
    display_of(name) -> 展示名（带窗口），不传就用 spec.label。
    """
    def label_for(name: str) -> str:
        if display_of is not None:
            return display_of(name)
        return spec_of(name).label

    def one(name: str) -> str:
        spec = spec_of(name)
        return "%s %s" % (label_for(name), fmt_value(values.get(name), spec.unit))

    available = [n for n in values if values.get(n) is not None]
    if not available:
        head = "没有可用行情，未计算因子"
    else:
        strong = [n for n in hit_names if values.get(n) is not None][:2]
        if not strong and top_name and values.get(top_name) is not None:
            strong = [top_name]          # 一个强项都没有时，至少说清最大贡献的是谁
        if strong:
            head = "入选：" + "、".join(one(n) for n in strong)
        else:
            head = "入选：暂无因子达到强项线"
        if laggard_name and values.get(laggard_name) is not None:
            head += "；%s 相对偏弱" % one(laggard_name)
    text = head + "。"
    if not tradable:
        text += "当日不可成交：%s。" % str(untradable_reason)
    return text
