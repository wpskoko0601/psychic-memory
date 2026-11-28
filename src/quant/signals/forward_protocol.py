# -*- coding: utf-8 -*-
"""前向验证协议（forward-protocol-0.1.0，2026-10-25 甲方第四步）。

【甲方原话】
「第四步：验证协议——这是"有没有能力"的唯一裁判
  你现在的 holdout 已经被消费 6 次，作废了。所以：
  1. 把 2026-01 之前的一切归为"探索"；
  2. 在 design 段用 walk-forward 选因子/定权重；
  3. 从现在起，冻结模型，前向跑 6–12 个月，用未来数据做唯一一次终审；
  4. 全程记 TRIAL-LEDGER（试过多少组合、多少次），多重比较校正后再看显著性；
  5. 前向期结束，只看两个数：成本后同口径超额（纯选股）和 Rank IC 的 t 值。」

【本模块做什么】
把「探索 / 前向」两段的时间边界、冻结清单、终审判据写成**机器可查的规则**，
让「我有没有偷看过未来」这件事变成可验证的，而不是靠自觉。

【三条铁律（写死）】
1. **探索段 = 2026-01-01 之前的一切**。探索段可以随便试（因子、权重、参数），
   但它的数字**永远不能**被当成能力证明（它是被选择过的）。
2. **前向段从 2026-01-01 起**，模型冻结。冻结清单 = 因子名单 + 方向 + 权重 +
   合成方式 + top_n + 持有期 + 成本口径。冻结后**任何**改动都算「新模型」，
   必须重新起一个前向起点（否则就是在前向段里调参 = 污染终审）。
3. **终审只看两个数**：
   ① 成本后**同口径**超额（纯选股）—— 组合 − 随机选股对照（第三层基准）；
   ② **Rank IC 的 t 值**。
   其余数字（胜率、绝对收益、夏普）**不进终审结论**，只作诊断附录。

【TRIAL-LEDGER】
每次探索都要登记：试了多少个因子、用了什么口径组合、留了谁。
显著性门槛按**累计试验次数**做 Bonferroni 校正 —— 试得越多门槛越高。
不登记 = 没有校正 = 数字不作数。

【纯 math 纪律】
不取数、不落库、不联网。冻结清单与台账的读写在本模块的纯函数里。
"""
from __future__ import annotations

import json
import math
import os
import time
from typing import Dict, List, Optional, Sequence, Tuple

__all__ = [
    "FORWARD_PROTOCOL_VERSION",
    "EXPLORE_END",
    "FORWARD_START",
    "FORWARD_MIN_MONTHS",
    "CLEAN_FORWARD_START",
    "CONTAMINATED_START",
    "CONTAMINATED_END",
    "MIN_EXCESS_PP",
    "MIN_IC_T",
    "is_explore_period",
    "is_forward_period",
    "period_of",
    "freeze_fingerprint",
    "check_frozen",
    "FinalVerdict",
    "judge_final",
    "REPORT_CONCLUSION",
    "LedgerEntry",
    "append_ledger",
    "load_ledger",
    "cumulative_tests",
]

FORWARD_PROTOCOL_VERSION = "forward-protocol-0.1.0"

# ★ 探索段终点 = 前向段起点 = 2026-01-01（甲方拍板）
EXPLORE_END = "2025-12-31"
FORWARD_START = "2026-01-01"
FORWARD_MIN_MONTHS = 6          # 甲方：前向跑 6–12 个月

# ★★ **干净前向起点 = 模型冻结日**（2026-10-25，甲方第四步第 3 条：
#   「从现在起，冻结模型，前向跑 6–12 个月，用未来数据做唯一一次终审」）。
#   为什么不能直接用 2026-01-01 起算：
#     · 2026-01 ~ 2026-10 这段数据**已经被看过**（holdout 已被消费 6 次，
#       且本仓 2026 年的日更信号都跑过）⇒ 它不是「未来数据」；
#     · 拿它做终审 = 拿已知答案当考卷 ⇒ 终审作废。
#   ⇒ 终审**只认 CLEAN_FORWARD_START 之后的交易日**。
#   ⇒ 冻结日之前的前向段数据仍可作「诊断」，但**不进终审结论**。
#
# 【2026-11-05 甲方修订·干净段起点后移】
#   2026-09-30~2026-10-28 为污染/诊断段（这段里跑过修复、也混着降级缓存与空壳 run），
#   **不作能力证据**；干净段起点定为 **2026-10-29**。
#   这是把起点向后移（更严格），不是回暖历史留出段，也不重算任何历史结果；
#   10-26~10-28 只是从干净日计数里剔除，计时不归零（本来也远未满 120 天）。
CLEAN_FORWARD_START = "2026-10-29"
CONTAMINATED_START = "2026-09-30"
CONTAMINATED_END = "2026-10-28"

# 终审门槛（甲方第四步第 5 条：只看两个数）
MIN_EXCESS_PP = 0.0             # 成本后同口径超额（纯选股）必须 > 0
MIN_IC_T = 2.0                  # Rank IC 的 t 值（用多重比较校正后的门槛替换）

# ★ 系统报告结论（甲方 2026-10-25 定稿）：无论终审两个数是过是不过，
#   当前公开报告的统一结论都是这一句 —— 不是「没能力」，也不是「全时段有能力」，
#   是有条件的能力，且仍在观察中。见 docs/regime_switch_prereg.md。
REPORT_CONCLUSION = "状态依赖型选股，观察中"


def is_explore_period(day: str) -> bool:
    """该日期属探索段（≤ 2025-12-31）。"""
    return str(day) <= EXPLORE_END


def is_forward_period(day: str) -> bool:
    """该日期属前向段（≥ 2026-01-01）。"""
    return str(day) >= FORWARD_START


def is_clean_forward_day(day: str) -> bool:
    """该日期属**干净前向段**（模型冻结日之后）—— 只有这段能进终审。"""
    return str(day) >= CLEAN_FORWARD_START


def period_of(day: str) -> str:
    """日期归段：explore / forward（按 2026-01-01 边界）。"""
    return "explore" if is_explore_period(day) else "forward"


def clean_period_of(day: str) -> str:
    """日期归段（按冻结日边界）：explore / contaminated / clean。

    · explore     ≤ 2025-12-31（探索段）
    · contaminated 2026-01-01 ~ 冻结日前（**已看过，不算未来数据**）
    · clean       ≥ 冻结日（唯一能进终审的段）
    """
    d = str(day)
    if d <= EXPLORE_END:
        return "explore"
    if d < CLEAN_FORWARD_START:
        return "contaminated"
    return "clean"


# ------------------------------------------------------------ 冻结清单 --
def freeze_fingerprint(model: Dict) -> str:
    """模型冻结指纹：因子名单 + 方向 + 权重 + 合成 + top_n + 持有期 + 成本。

    ★ 用 sha1（仓内已有的指纹惯例），输入是**规范化后的 JSON**（键排序）。
      任何一项变了 ⇒ 指纹变 ⇒ 判定「模型已被改动，前向段作废」。
    """
    import hashlib
    norm = {
        "factors": sorted([
            {"name": str(f.get("name", "")),
             "higher_is_better": bool(f.get("higher_is_better", True)),
             "weight": round(float(f.get("weight", 0.0)), 8)}
            for f in (model.get("factors") or [])
        ], key=lambda d: d["name"]),
        "combine": str(model.get("combine", "equal")),
        "top_n": int(model.get("top_n", 0)),
        "hold_days": int(model.get("hold_days", 0)),
        "round_trip_cost": round(float(model.get("round_trip_cost", 0.0)), 8),
        "regime_flip": bool(model.get("regime_flip", False)),
    }
    blob = json.dumps(norm, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def check_frozen(model: Dict, frozen_fp: str) -> Dict:
    """核对当前模型是否仍是冻结时那一个。

    返回 {ok, current_fp, frozen_fp, changed_fields:[...]}。
    changed_fields 列出变了哪些项 —— 定位问题用，不只是报个 bool。
    """
    cur = freeze_fingerprint(model)
    if cur == frozen_fp:
        return {"ok": True, "current_fp": cur, "frozen_fp": frozen_fp,
                "changed_fields": []}
    # 逐项比对，给出具体变了哪几项
    changed = []
    frozen_model = model.get("_frozen_snapshot") or {}
    if frozen_model:
        for key in ("combine", "top_n", "hold_days", "round_trip_cost", "regime_flip"):
            if str(model.get(key)) != str(frozen_model.get(key)):
                changed.append("%s: %s → %s" % (key, frozen_model.get(key),
                                                 model.get(key)))
        fnow = {f.get("name"): f for f in (model.get("factors") or [])}
        fold = {f.get("name"): f for f in (frozen_model.get("factors") or [])}
        for n in sorted(set(fnow) | set(fold)):
            a, b = fold.get(n), fnow.get(n)
            if a is None or b is None:
                changed.append("因子 %s %s" % (n, "新增" if b else "删除"))
            elif (a.get("weight"), a.get("higher_is_better")) != \
                 (b.get("weight"), b.get("higher_is_better")):
                changed.append("因子 %s 权重/方向变了" % n)
    return {"ok": False, "current_fp": cur, "frozen_fp": frozen_fp,
            "changed_fields": changed}


# ------------------------------------------------------------ 终审判据 --
class FinalVerdict(dict):
    """终审结论（dict 子类）。"""


def judge_final(excess_pp: Optional[float], ic_t: Optional[float],
                threshold_ic_t: Optional[float] = None,
                n_days: int = 0, min_days: int = 120,
                extra: Optional[Dict] = None) -> FinalVerdict:
    """终审判决：只看两个数。

    判据（写死，不看结果挑说法）：
      ① 成本后同口径超额（纯选股）> MIN_EXCESS_PP
      ② Rank IC 的 t 值 > 门槛（默认 MIN_IC_T=2；若给了多重比较校正门槛则用它）
      ③ 前向天数 ≥ min_days（默认 120 个交易日 ≈ 6 个月）
    三条全过 ⇒ 「通过」；任一条不过 ⇒ 「不通过」，并写清是哪条不过。
    """
    thr = MIN_IC_T if threshold_ic_t is None else float(threshold_ic_t)
    checks = []

    checks.append({
        "name": "成本后同口径超额（纯选股）",
        "value": excess_pp,
        "threshold": MIN_EXCESS_PP,
        "ok": (excess_pp is not None and float(excess_pp) > MIN_EXCESS_PP),
    })
    checks.append({
        "name": "Rank IC 的 t 值",
        "value": ic_t,
        "threshold": thr,
        "ok": (ic_t is not None and float(ic_t) > thr),
    })
    checks.append({
        "name": "前向交易日数",
        "value": n_days,
        "threshold": min_days,
        "ok": (n_days >= min_days),
    })

    failed = [c["name"] for c in checks if not c["ok"]]
    passed = not failed
    verdict = "通过：这套系统有可验证的选股能力" if passed else \
              "不通过：%s" % "、".join(failed)

    return FinalVerdict(
        passed=passed,
        verdict=verdict,
        checks=checks,
        failed=[],
        n_days=n_days,
        report_conclusion=REPORT_CONCLUSION,
        note=("终审只看两个数（成本后同口径超额 + Rank IC t 值），"
              "其余数字只作诊断附录，不进结论。无论终审结果如何，"
              "公开报告结论统一为「%s」。" % REPORT_CONCLUSION),
        extra=extra or {},
    )


# --------------------------------------------------------- TRIAL-LEDGER --
class LedgerEntry(dict):
    """台账条目（dict 子类）。"""


def load_ledger(path: str) -> List[Dict]:
    """读台账（不存在 ⇒ 空列表）。"""
    if not os.path.exists(path):
        return []
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f) or []
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def cumulative_tests(ledger: Sequence[Dict]) -> int:
    """累计试验次数（多重比较校正的分母）。"""
    return sum(int(e.get("n_tests", 0) or 0) for e in ledger)


def append_ledger(path: str, entry: Dict) -> Dict:
    """追加一条台账（append-only：只追加，不改历史条目）。

    ★ 每条都带 `cumulative_tests` 与 `cumulative_threshold_t`
      —— 显著性门槛按**累计**试验数校正，不只是本轮。
    """
    ledger = load_ledger(path)
    e = dict(entry)
    e.setdefault("ts", time.strftime("%Y-%m-%d %H:%M:%S"))
    e.setdefault("period", "explore")
    total = cumulative_tests(ledger) + int(e.get("n_tests", 0) or 0)
    e["cumulative_tests"] = total
    try:
        from quant.signals import alpha_eval as ae
        e["cumulative_threshold_t"] = ae.multiplicity_guard(total)["bonferroni_t"]
    except Exception:                                       # noqa: BLE001
        e["cumulative_threshold_t"] = None
    ledger.append(e)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(json.dumps(ledger, ensure_ascii=False, indent=2).encode("utf-8"))
    return e
