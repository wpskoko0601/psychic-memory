# -*- coding: utf-8 -*-
"""研究线 · 参数口径治理登记账（param-governance-0.1.0）。

为什么要有这一层
----------------
专业复盘第八道（末道）软肋：参数治理。系统已有 param_guard 三件套（白名单 _LOCKED 12 个受控参数
+ 唯一入口 apply_upgrade + 运行时指纹守卫），纪律也明文「模型冻结、改数字必须走 param_guard
唯一入口；5bp 滑点 / ROUND_TRIP 等是未标定保守估计、不进守卫」。但**没有一张把「谁受控、
谁不受控、来源、优先级、能否绕过」捋清的登记账**，审计一眼看不出口径全貌。

本模块把「参数口径」做成一张可审计账：受控参数（来自 param_guard 事实）+ 明令不受控的保守
常量（如 DEFAULT_SLIPPAGE_BPS=5、ROUND_TRIP 冻结值），逐条登记「来源 / 能否改 / 优先级」，
并判定「是否存在绕过唯一入口的裸改风险」（按规则：受控参数若在某处出现字面硬编码且非默认值，
即标记 'need_review'）。纯函数、只读事实、不擅自改任何参数值。

输入约定
--------
    controlled : 受控参数清单，list[dict]，每项 {name, zh, kind, writable, source, entry}；
                 典型来源是 param_guard._LOCKED 的投影（由调用方传入，模块不 import 核心改写）。
    uncontrolled : 不受控保守常量清单，list[dict]，每项 {name, value, source, note}；
                  如 {'name':'DEFAULT_SLIPPAGE_BPS','value':5.0,'source':'cost_profile.py'}。
    hardcodes : 可选的「代码里出现的字面硬编码值」扫描结果 list[dict]{name, value, file}，
                用于判『硬编码是否偏离默认值（裸改风险）』。缺省为空 = 不判绕过。
"""

from __future__ import annotations

from typing import Dict, List, Optional, Sequence

PARAM_GOVERNANCE_VERSION = "param-governance-0.1.0"


def _default_value(spec: Dict) -> Optional[float]:
    """从受控参数项里取默认/基准值（用于和硬编码比对）。"""
    v = spec.get("default")
    if isinstance(v, (int, float)):
        return float(v)
    # 滑点模型默认是 JSON 串，特判 bps
    if isinstance(v, str) and "bps" in v:
        try:
            import json as _json
            return float(_json.loads(v).get("bps", 0.0))
        except Exception:
            return None
    return None


def _effective_value(spec: Dict, raw) -> Optional[float]:
    """取硬编码 raw 的『有效数值』，JSON 类型取 bps，其余尝试 float。"""
    if spec.get("kind") == "json" and isinstance(raw, str) and "bps" in raw:
        try:
            import json as _json
            return float(_json.loads(raw).get("bps", 0.0))
        except Exception:
            return None
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


def register(controlled: Sequence[Dict],
             uncontrolled: Sequence[Dict],
             hardcodes: Optional[Sequence[Dict]] = None) -> dict:
    """生成参数口径登记账。

    返回：受控账 + 不受控账 + 绕过风险列表 + 优先级统计 + 总结论。
    """
    ctrl_rows = []
    for s in controlled:
        ctrl_rows.append({
            "name": s.get("name"),
            "zh": s.get("zh"),
            "kind": s.get("kind"),
            "writable": bool(s.get("writable")),
            "source": s.get("source") or ("config.yaml" if s.get("writable") else "代码常量/契约"),
            "entry": "apply_upgrade 唯一入口" if s.get("writable") else "不可从入口改（改需代码变更）",
            "priority": "high" if not s.get("writable") else "normal",
        })
    unc_rows = []
    for u in uncontrolled:
        unc_rows.append({
            "name": u.get("name"),
            "value": u.get("value"),
            "source": u.get("source"),
            "note": u.get("note", ""),
            "entry": "不进守卫（保守估计/冻结值，改需评审）",
            "priority": "frozen",
        })

    # 绕过风险：受控参数里若有硬编码值偏离默认，标 need_review
    bypass = []
    hc = list(hardcodes or [])
    for s in controlled:
        dv = _default_value(s)
        if dv is None:
            continue
        for h in hc:
            if str(h.get("name")) == str(s.get("name")):
                hv = _effective_value(s, h.get("value"))
                if hv is None:
                    continue
                if abs(hv - dv) > 1e-9:
                    bypass.append({
                        "name": s.get("name"),
                        "default": dv,
                        "hardcoded": hv,
                        "file": h.get("file"),
                        "risk": "need_review",
                        "reason": "受控参数出现偏离默认的字面硬编码，疑似绕过唯一入口",
                    })

    n_high = sum(1 for r in ctrl_rows if r["priority"] == "high")
    return {
        "version": PARAM_GOVERNANCE_VERSION,
        "controlled": ctrl_rows,
        "uncontrolled": unc_rows,
        "bypass_risks": bypass,
        "stats": {
            "n_controlled": len(ctrl_rows),
            "n_uncontrolled": len(unc_rows),
            "n_contract_high": n_high,
            "n_bypass_risk": len(bypass),
        },
        "verdict": ("存在绕过唯一入口的硬编码风险，需复核" if bypass
                    else "受控参数均走单一入口，口径一致"),
        "note": "不受控项为系统声明的保守估计/冻结值，不在守卫范围，但改动需评审留痕",
    }


def diagnose(controlled: Sequence[Dict],
             uncontrolled: Sequence[Dict],
             hardcodes: Optional[Sequence[Dict]] = None) -> dict:
    """聚合诊断 + flags。"""
    reg = register(controlled, uncontrolled, hardcodes=hardcodes)
    flags = []
    if reg["stats"]["n_bypass_risk"] > 0:
        flags.append("参数治理风险：%d 个受控参数疑似绕过唯一入口（见 bypass_risks）"
                     % reg["stats"]["n_bypass_risk"])
    if reg["stats"]["n_contract_high"] == 0:
        flags.append("契约型参数登记为空，需确认 param_guard 白名单是否加载")
    return {"register": reg, "flags": flags,
            "verdict": reg["verdict"]}


__all__ = [
    "PARAM_GOVERNANCE_VERSION",
    "register",
    "diagnose",
]
