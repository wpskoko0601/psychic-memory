# -*- coding: utf-8 -*-
"""组合层 · 情绪五档 → 风险预算（任务卡 103 活1/活3 的落位与探针）。

一句话：把终端的「上涨占比定档 → 预算三数」整套规则搬进引擎，数值唯一真源是
``data/regime_budget.json``（从终端 ``regimeConfig.ts`` / ``sentimentCurve.ts``
逐字搬运）；终端界面照常自己展示，引擎组合层消费同一张表。

三处同数（活3 探针 ``verify_table`` 钉住）：
    终端代码原文  ===  data/regime_budget.json  ===  引擎消费层（本模块读的表）
    ——读的是本仓 `ui/` 下的终端源文件（只读），不是引擎自己的转抄。

使用：
    from quant.portfolio import regime_budget as rb
    rb.regime_of_up_ratio(21.9)            # -> "freeze"
    rb.budget_of("froth")                  # -> {"max_per_stock": 0.10, ...}
    rb.budget_at_pctl(85)                  # -> 平滑曲线插值（卡2 连续化）
    rb.apply_to_params(params, cfg)        # 消费钩子（portfolio_env.params 里调）

⚠️ 缺省（配置里没有「组合.情绪档位」）时 ``apply_to_params`` 原样返回 ——
   引擎现行默认（单票 10% 等）一字不动；启用 regime 是显式配置行为。
"""

import json
import os

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

ROOT = _ROOT
PARAM_JSON = os.path.join(ROOT, "data", "regime_budget.json")
# 终端源文件（只读探针用）。终端已在卡104并入本仓 `ui/`，故走**仓内相对路径**；
# 2026-10-22 卡110 前这里是 `../智选股/...` 跨仓路径，旧仓归档后必然读不到。
TERMINAL_REGIME_TS = os.path.join(ROOT, "ui", "src", "lib", "regimeConfig.ts")
TERMINAL_CURVE_TS = os.path.join(ROOT, "ui", "src", "lib", "sentimentCurve.ts")

_CACHE = None


class RegimeBudgetError(Exception):
    """regime 参数表加载/消费出错。"""


def _table() -> dict:
    global _CACHE
    if _CACHE is None:
        try:
            with open(PARAM_JSON, encoding="utf-8") as f:
                _CACHE = json.load(f)
        except Exception as e:                       # noqa: BLE001 —— 表坏了必须大声死
            raise RegimeBudgetError("regime 参数表读不了（%s）：%s" % (PARAM_JSON, e))
    return _CACHE


# ---------------------------------------------------------------------------
# 档位判定（逐字搬运 regimeOfUpRatio 的阈值链）
# ---------------------------------------------------------------------------
def regime_of_up_ratio(up_ratio) -> str:
    """按上涨占比（%）定档。样本不足（None/NaN）按 warm —— 与终端同。"""
    try:
        v = float(up_ratio)
    except (TypeError, ValueError):
        v = float("nan")
    if v != v:                                        # NaN
        return str(_table()["thresholds"]["fallback"])
    for step in _table()["thresholds"]["chain"]:
        lt = step["lt"]
        if lt is None or v < float(lt):
            return str(step["regime"])
    return str(_table()["thresholds"]["chain"][-1]["regime"])


def regime_order() -> list:
    return list(_table()["regime_order"])


def regime_cn(regime: str) -> str:
    return str(_table()["regime_cn"][regime])


# ---------------------------------------------------------------------------
# 预算三数
# ---------------------------------------------------------------------------
def budget_of(regime: str) -> dict:
    b = _table()["budget"].get(str(regime))
    if not b:
        raise RegimeBudgetError("未知档位：%r（可用：%s）" % (regime, "、".join(regime_order())))
    return {k: (int(v) if k == "max_positions" else float(v)) for k, v in b.items()}


def budget_at_pctl(p) -> dict:
    """情绪分位 p(0~100) 的平滑预算（分段线性；卡2 连续化）。

    节点 [10,30,50,70,90]，三数分别插值；p 越热预算越紧。
    """
    t = _table()["curve"]
    nodes = [float(x) for x in t["nodes"]]
    try:
        p = float(p)
    except (TypeError, ValueError):
        raise RegimeBudgetError("情绪分位必须是数，收到 %r" % (p,))
    if not (0.0 <= p <= 100.0):
        raise RegimeBudgetError("情绪分位必须在 0~100，收到 %r" % p)

    def interp(vals):
        ys = [float(v) for v in vals]
        if p <= nodes[0]:
            return ys[0]
        if p >= nodes[-1]:
            return ys[-1]
        for i in range(len(nodes) - 1):
            if nodes[i] <= p <= nodes[i + 1]:
                w = (p - nodes[i]) / (nodes[i + 1] - nodes[i])
                return ys[i] + w * (ys[i + 1] - ys[i])
        return ys[-1]

    return {"max_per_stock": round(interp(t["max_per_stock"]), 6),
            "max_positions": int(round(interp(t["max_positions"]))),
            "max_total_risk": round(interp(t["max_total_risk"]), 6)}


def debounce() -> dict:
    return {"confirm_days": int(_table()["debounce"]["confirm_days"]),
            "confirm_days_cooling": int(_table()["debounce"]["confirm_days_cooling"])}


def min_regime_sample() -> int:
    return int(_table()["min_regime_sample"])


def liquidation() -> dict:
    """判定日清算登记（2027-01-14，归引擎账本）。"""
    return dict(_table()["liquidation"])


# ---------------------------------------------------------------------------
# 消费钩子（portfolio 层唯一接入点）
# ---------------------------------------------------------------------------
def resolve_budget(cfg: dict) -> dict:
    """按配置解析出本档预算三数。

    配置（三选一，都读「组合.情绪档位」下）：
        组合.情绪档位 = {"regime": "froth"}          # 直接指定档位
        组合.情绪档位 = {"up_ratio": 21.9}           # 按上涨占比定档
        组合.情绪档位 = {"pctl": 85}                 # 按情绪分位走平滑曲线
    没配 → 返回 None（不启用 regime，现行默认一字不动）。
    """
    spec = None
    grp = cfg.get("组合") if isinstance(cfg, dict) else None
    if isinstance(grp, dict):
        spec = grp.get("情绪档位")
    if spec in (None, "", {}):
        return None
    if not isinstance(spec, dict):
        raise RegimeBudgetError("「组合.情绪档位」必须是对象（regime / up_ratio / pctl 三选一），收到 %r" % (spec,))
    if spec.get("pctl") is not None:
        return {"regime": None, **budget_at_pctl(spec["pctl"]), "pctl": float(spec["pctl"])}
    if spec.get("up_ratio") is not None:
        r = regime_of_up_ratio(spec["up_ratio"])
        return {"regime": r, "regime_cn": regime_cn(r), **budget_of(r), "up_ratio": float(spec["up_ratio"])}
    if spec.get("regime") is not None:
        r = str(spec["regime"])
        return {"regime": r, "regime_cn": regime_cn(r), **budget_of(r)}
    raise RegimeBudgetError("「组合.情绪档位」里没有 regime / up_ratio / pctl 任何一个。")


def apply_to_params(params: dict, cfg: dict) -> dict:
    """把 regime 预算并入组合层参数 dict（并进指纹，不同档位 = 不同计划）。

    覆盖三处：position_cap（单票上限）、total_pos_cap（总仓位上限=总风险预算）、
    max_positions（持仓只数上限，原 params 没有这一项，新增）。
    原值保留在 params["regime"]["overridden"] 里，对账能看出来被档位改过什么。
    """
    bud = resolve_budget(cfg)
    if bud is None:
        return params
    out = dict(params)
    out["position_cap"] = round(float(bud["max_per_stock"]), 6)
    out["total_pos_cap"] = round(float(bud["max_total_risk"]), 6)
    out["max_positions"] = int(bud["max_positions"])
    out["regime"] = {
        "regime": bud.get("regime"), "regime_cn": bud.get("regime_cn"),
        "pctl": bud.get("pctl"), "up_ratio": bud.get("up_ratio"),
        "source": "data/regime_budget.json",
        "overridden": {"position_cap": params.get("position_cap"),
                       "total_pos_cap": params.get("total_pos_cap")},
    }
    return out


# ---------------------------------------------------------------------------
# 活3 探针：三处同数（终端代码 === 引擎参数表 === 引擎消费层）
# ---------------------------------------------------------------------------
def _extract_regime_map(ts_text: str) -> dict:
    """从终端 regimeConfig.ts 原文里抠 REGIME_MAP 五档数值（只读）。"""
    import re
    m = re.search(r"REGIME_MAP[^=]*=\s*\{(.*?)\n\};", ts_text, re.S)
    if not m:
        raise RegimeBudgetError("终端 regimeConfig.ts 里没找到 REGIME_MAP（对方改版了？）")
    out = {}
    for rm in re.finditer(
            r"(freeze|repair|warm|hot|froth)\s*:\s*\{\s*maxPerStock:\s*([\d.]+)\s*,"
            r"\s*maxPositions:\s*(\d+)\s*,\s*maxTotalRisk:\s*([\d.]+)", m.group(1)):
        out[rm.group(1)] = {"max_per_stock": float(rm.group(2)),
                            "max_positions": int(rm.group(3)),
                            "max_total_risk": float(rm.group(4))}
    if len(out) != 5:
        raise RegimeBudgetError("REGIME_MAP 只抠到 %d 档（应 5）" % len(out))
    return out


def _extract_thresholds(ts_text: str) -> list:
    import re
    m = re.search(r"regimeOfUpRatio[^{]*\{(.*?)\n\}", ts_text, re.S)
    if not m:
        raise RegimeBudgetError("没找到 regimeOfUpRatio 阈值链")
    chain = []
    for rm in re.finditer(r"(\w+)\s*<\s*([\d.]+)\)?\s*return\s*'(\w+)'", m.group(1)):
        chain.append({"regime": rm.group(3), "lt": float(rm.group(2))})
    chain.append({"regime": "froth", "lt": None})
    return chain


def _extract_curve(ts_text: str) -> dict:
    import re
    def arr(name):
        m = re.search(r"export const %s\s*=\s*\[([^\]]+)\]" % name, ts_text)
        if not m:
            raise RegimeBudgetError("sentimentCurve.ts 里没找到 %s" % name)
        return [float(x) for x in m.group(1).replace(",", " ").split()]
    return {"nodes": arr("CURVE_NODES"), "max_total_risk": arr("CURVE_RISK"),
            "max_per_stock": arr("CURVE_PERSTOCK"), "max_positions": arr("CURVE_POSITIONS")}


def verify_table() -> dict:
    """三处同数探针：逐数比对 终端源码 ↔ 引擎参数表。

    返回 {"pass": bool, "checked": int, "fail": [...]}。
    终端源文件不在时明确报"读不到终端源"（探针坏了 ≠ 数据错了，但不静默通过）。
    """
    fails, checked = [], 0

    def eq(tag, a, b):
        nonlocal checked
        checked += 1
        if a != b:
            fails.append("%s：终端=%r 引擎=%r" % (tag, a, b))

    try:
        with open(TERMINAL_REGIME_TS, encoding="utf-8") as f:
            regime_ts = f.read()
    except OSError as e:
        return {"pass": False, "checked": 0, "fail": ["读不到终端源 regimeConfig.ts（%s）" % e]}
    try:
        with open(TERMINAL_CURVE_TS, encoding="utf-8") as f:
            curve_ts = f.read()
    except OSError as e:
        return {"pass": False, "checked": 0, "fail": ["读不到终端 sentimentCurve.ts（%s）" % e]}

    theirs = _extract_regime_map(regime_ts)
    mine = _table()["budget"]
    for r in regime_order():
        theirs[r] = {k: (int(v) if k == "max_positions" else float(v)) for k, v in theirs[r].items()}
        mine[r] = {k: (int(v) if k == "max_positions" else float(v)) for k, v in mine[r].items()}
        for k in ("max_per_stock", "max_positions", "max_total_risk"):
            eq("budget.%s.%s" % (r, k), theirs[r][k], mine[r][k])

    for i, step in enumerate(_extract_thresholds(regime_ts)):
        mine_lt = _table()["thresholds"]["chain"][i]
        eq("threshold.%s" % step["regime"], step["lt"], mine_lt["lt"])
        eq("threshold.%s.regime" % i, step["regime"], mine_lt["regime"])

    cv = _extract_curve(curve_ts)
    for k in ("nodes", "max_total_risk", "max_per_stock", "max_positions"):
        eq("curve.%s" % k, cv[k], [float(x) for x in _table()["curve"][k]])

    return {"pass": not fails, "checked": checked, "fail": fails}
