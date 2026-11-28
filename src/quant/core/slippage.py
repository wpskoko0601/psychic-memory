# -*- coding: utf-8 -*-
"""滑点模型（slippage-0.1.0）· 模型定义 + 校验 + 应用到成交价

一句话
------
把「成交价 = T+1 开盘价」改成「成交价 = T+1 开盘价 × (1 ± 单边滑点)」，
滑点系数是**受管控参数**（param_guard 白名单里的 slippage_model），
只能通过 `apply_upgrade` 改，改一次留一条审计。

为什么系数默认是 0
------------------
本项目当前**没有任何真实撮合记录**：模拟盘的成交价直接取 T+1 开盘价，
系统不记录委托价与成交价之差，也没有盘口/委托队列数据。
也就是说滑点从来没有被观测过 —— 见 `simulation/slippage_audit.py` 的可识别性证明。
在拿到独立观测之前，任何非零系数都是凭空捏造，所以默认 0（= 现状口径，不改变任何历史结果）。

机制上怎么防「硬造系数」
------------------------
`slippage_model` 里带两个标定元信息：`calibrated`（是否已由真实成交标定过）、
`n_samples`（标定用的独立成交笔数）。`validate()` 强制三者自洽：

    bps = 0  → calibrated 必须 False、n_samples 必须 0
    bps ≠ 0  → calibrated 必须 True、n_samples 必须 ≥ MIN_CALIB_SAMPLES

于是「随手填一个 5bp」在入口就会被拒绝：要么承认它没标定（那 bps 就必须是 0），
要么拿出样本笔数（不够就过不了 MIN_CALIB_SAMPLES）。这不是靠人自觉，是过不去。

口径（待拍板项在文档里单列）
----------------------------
· sides = "both"：买卖各滑一次（买贵一点、卖便宜一点），双边口径；
· sides = "buy"：只有买入滑（卖方冲击不计），单边口径；
· mode  = "prop"：按成交价比例（bps）；"tier" 按价格档位，本版**未实现**，
  传进来直接报错，不允许静默退化成按比例。
"""

from __future__ import annotations

import json
import logging
from typing import Any, Dict, Optional

SLIPPAGE_VERSION = "slippage-0.1.0"

# 标定所需的最小独立成交笔数。
# 依据见 docs/交付_滑点建模.md「样本量门槛」一节：从跳空里回归滑点，
# 噪声 sd≈124bp，要分辨 5bp 需要约 5.9 万笔；而若换成「直接观测委托-成交差」
# （噪声量级 5~15bp），300 笔就能把 5bp 估到 ±20%。取 300 作为下限。
MIN_CALIB_SAMPLES = 300

# 允许的取值枚举（写死的常量，不是配置项：改它们等于改口径，必须走代码变更）
MODES = ("prop", "tier")
IMPLEMENTED_MODES = ("prop",)
SIDES = ("both", "buy")

DEFAULT_MODEL: Dict[str, Any] = {
    "bps": 0.0,          # 单边滑点，单位 bp（1bp = 0.01%）
    "mode": "prop",      # 计价方式：prop = 按比例
    "sides": "both",     # both = 买卖都滑；buy = 只滑买入
    "calibrated": False,  # 是否由真实成交标定过
    "n_samples": 0,      # 标定所用独立成交笔数
}

_FIELDS = ("bps", "mode", "sides", "calibrated", "n_samples")

log = logging.getLogger("quant.slippage")


class SlippageError(ValueError):
    """滑点模型取值不合法（自洽性不过 / 未实现的口径 / 类型错）。"""


def parse(raw) -> Dict[str, Any]:
    """把配置里的值（JSON 字符串或 dict）解析成标准模型，缺字段补默认。"""
    if raw is None:
        return dict(DEFAULT_MODEL)
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return dict(DEFAULT_MODEL)
        try:
            raw = json.loads(text)
        except ValueError as exc:
            raise SlippageError("滑点模型不是合法 JSON：%r（%s）" % (text, exc))
    if not isinstance(raw, dict):
        raise SlippageError("滑点模型要字典，收到 %r" % (type(raw).__name__,))
    unknown = [k for k in raw if k not in _FIELDS]
    if unknown:
        raise SlippageError("滑点模型里有不认识的字段：%s（只认 %s）"
                            % ("、".join(unknown), "、".join(_FIELDS)))
    out = dict(DEFAULT_MODEL)
    out.update(raw)
    return out


def validate(model) -> Dict[str, Any]:
    """校验并归一化。**不自洽就报错，不猜、不修**。"""
    m = parse(model)
    try:
        m["bps"] = float(m["bps"])
    except (TypeError, ValueError):
        raise SlippageError("bps 要数字，收到 %r" % (m.get("bps"),))
    if m["bps"] != m["bps"]:                        # NaN
        raise SlippageError("bps 是 NaN")
    if m["bps"] < 0:
        raise SlippageError("bps 不能为负（%r）：滑点方向由买卖方向决定，不该用负数反号"
                            % (m["bps"],))

    m["mode"] = str(m["mode"]).strip().lower()
    if m["mode"] not in MODES:
        raise SlippageError("mode 只能是 %s，收到 %r" % ("/".join(MODES), m["mode"]))
    if m["mode"] not in IMPLEMENTED_MODES:
        raise SlippageError("mode=%s（按价格档位）本版**未实现**：不允许静默退化成按比例。"
                            "要启用先实现 apply() 的分档分支并补自检。" % m["mode"])

    m["sides"] = str(m["sides"]).strip().lower()
    if m["sides"] not in SIDES:
        raise SlippageError("sides 只能是 %s，收到 %r" % ("/".join(SIDES), m["sides"]))

    if not isinstance(m["calibrated"], bool):
        raise SlippageError("calibrated 要布尔值，收到 %r" % (m["calibrated"],))
    try:
        ns = m["n_samples"]
        if isinstance(ns, bool) or float(ns) != int(float(ns)):
            raise ValueError
        m["n_samples"] = int(float(ns))
    except (TypeError, ValueError):
        raise SlippageError("n_samples 要整数，收到 %r" % (m.get("n_samples"),))
    if m["n_samples"] < 0:
        raise SlippageError("n_samples 不能为负")

    # ── 自洽性：这一条是「不许硬造系数」的机制落点 ──
    if m["bps"] == 0.0:
        if m["calibrated"] or m["n_samples"]:
            raise SlippageError(
                "bps=0 却标着 calibrated=%r / n_samples=%r —— 自相矛盾。"
                "零滑点就是「未标定」的状态，别给它挂标定标签。"
                % (m["calibrated"], m["n_samples"]))
    else:
        if not m["calibrated"]:
            raise SlippageError(
                "bps=%r 但 calibrated=False —— 没标定过的系数不许上。"
                "滑点系数必须由真实委托/成交记录回归得出（本卡红线）。" % (m["bps"],))
        if m["n_samples"] < MIN_CALIB_SAMPLES:
            raise SlippageError(
                "bps=%r 只用了 %d 笔标定，低于下限 %d 笔 —— 样本不够就不许上系数。"
                % (m["bps"], m["n_samples"], MIN_CALIB_SAMPLES))
    return m


def validate_json(text) -> str:
    """给 param_guard 用：校验后返回**规范化 JSON 字符串**（写配置用，一行好改）。"""
    return to_json(validate(text))


def to_json(model) -> str:
    m = model if isinstance(model, dict) else parse(model)
    ordered = {k: m[k] for k in _FIELDS}
    if isinstance(ordered["bps"], float) and ordered["bps"] == int(ordered["bps"]):
        ordered["bps"] = float(ordered["bps"])
    return json.dumps(ordered, ensure_ascii=False, sort_keys=False)


def effective_bps(model, side: str) -> float:
    """这一边实际适用的滑点（bp）。单边口径下卖出返回 0。"""
    m = validate(model)
    if m["bps"] == 0.0:
        return 0.0
    s = str(side or "").strip().lower()
    if s not in ("buy", "sell"):
        raise SlippageError("side 只能是 buy/sell，收到 %r" % (side,))
    if m["sides"] == "buy" and s == "sell":
        return 0.0
    return m["bps"]


def apply_price(price: float, side: str, model) -> float:
    """把开盘价换成成交价：买入往上偏、卖出往下偏。

    模型非法直接抛错（不静默当 0）—— 这是有意的：
    参数坏了就该在运行前被守卫拦住，不该悄悄按零滑点跑出一份「看起来正常」的结果。
    （2026-10-23 审计清理：原来的 `strict` 参数声明了但函数体从未使用、
    docstring 还描述了它的行为——死参数只会误导读者，已删。守卫行为不变：
    任何情况下模型不合法都抛 SlippageError。）
    """
    p = float(price)
    if p <= 0:
        return p
    bps = effective_bps(model, side)
    if bps == 0.0:
        return p
    s = str(side).strip().lower()
    if s == "buy":
        return p * (1.0 + bps / 10000.0)
    return p * (1.0 - bps / 10000.0)


def describe(model) -> str:
    """人话。零滑点必须说清楚「未标定」，不能只显示 0。"""
    try:
        m = validate(model)
    except SlippageError as exc:
        return "滑点模型不合法（%s）" % exc
    if m["bps"] == 0.0:
        return "零滑点（未标定：无真实撮合观测，成交价 = T+1 开盘价）"
    side_txt = "买卖双边" if m["sides"] == "both" else "仅买入单边"
    return "单边 %.1fbp（%s，%d 笔标定）" % (m["bps"], side_txt, m["n_samples"])


def is_zero(model) -> bool:
    return float(parse(model)["bps"]) == 0.0
