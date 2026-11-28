# -*- coding: utf-8 -*-
"""跨仓因子总表（v1.0，任务卡 101 活1）。

三个来源合成一张表：

| 来源 | 条数 | 真源 |
|---|---|---|
| 引擎 | 4 | `signals/factor_lib.py` 登记的打分因子 |
| 研究线 | 9 | `signals/factor_lib_ext.py`（6 冻结 + 3 扩展，只收编不接管） |
| 终端 | 94 | `data/factor_catalog_redradish.csv`（从 `FACTOR-REGISTRY.md` 抽的结论快照，只读对接） |

**徽章口径（不许自定义）**：
- 已验证 —— 有 OOS/门禁证据且方向成立（研究线侧必须是 design 与 holdout ICIR 同号且 max|ICIR|≥0.3）
- 未验证 —— 有定义但拿不到数据 / 没做过 OOS / 证据不足
- 负alpha —— 测出来方向是反的（原文档给的是负超额或负 t）
- 判否 —— 过不了门槛，封卷不再复活
- 噪声 —— 两段不同向，无稳定区分度
- 未上线 —— 验证通过但不进排序（卡增量/卡强度层）
- 作废 —— 数据段或口径已废弃
- 非因子 —— 制度/机制/参数，不是因子

总表是**产物**，不是真源：改因子必须先改代码，再重跑
`scripts/build_factor_catalog.py`；`verify_factor_catalog.py` 会打「表与代码不一致」。
"""

from __future__ import annotations

import csv
import json
import os
from typing import Dict, List, Optional

from . import factor_lib
from .factor_lib_ext import EXTERNAL_FACTORS

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__)))))
REDRADISH_CSV = os.path.join(ROOT, "data", "factor_catalog_redradish.csv")
GATE_JSON = os.path.join(ROOT, "data", "factor_gate_caiyuan.json")        # 引擎 4 因子（本卡新跑）
GATE_TRACTOR_JSON = os.path.join(ROOT, "data", "factor_gate_tractor.json")  # 研究线 9 因子（既有报告快照）
CATALOG_JSON = os.path.join(ROOT, "data", "factor_catalog.json")
CATALOG_MD = os.path.join(ROOT, "docs", "因子总表.md")

BADGES = ("已验证", "未验证", "负alpha", "判否", "噪声", "未上线", "作废", "非因子")
# 门禁判据（照抄研究线 scripts/factor_research.py 的 _badge/门槛，不许自己改数）
GATE_MIN_ABS_ICIR = 0.3


def gate_verdict(design_icir: Optional[float], holdout_icir: Optional[float]) -> Dict[str, str]:
    """研究线 design/holdout 门禁：同号 且 max(|d|,|h|) >= 0.3 才叫通过。

    返回 {'verdict': 通过/不通过/样本不足, 'reason': 人话原因}
    """
    if design_icir is None or holdout_icir is None:
        return {"verdict": "样本不足", "reason": "设计段或留出段 ICIR 缺值"}
    d, h = float(design_icir), float(holdout_icir)
    if d * h < 0:
        return {"verdict": "不通过", "reason": "设计段与留出段反号（%+.3f / %+.3f）→ 过拟合" % (d, h)}
    if max(abs(d), abs(h)) < GATE_MIN_ABS_ICIR:
        return {"verdict": "不通过",
                "reason": "同号但强度不足（max|ICIR|=%.3f < %.1f）" % (max(abs(d), abs(h)), GATE_MIN_ABS_ICIR)}
    return {"verdict": "通过", "reason": "同号且强（%+.3f / %+.3f，max|ICIR|=%.3f）" % (d, h, max(abs(d), abs(h)))}


def _load_gate_file(path: str) -> Dict[str, dict]:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return {}
    return {row["name"]: row for row in data.get("factors", [])}


def load_gate() -> Dict[str, dict]:
    """引擎 4 因子的门禁结果（本卡用研究线 ICFramework 跑出来的）。"""
    return _load_gate_file(GATE_JSON)


def load_gate_tractor() -> Dict[str, dict]:
    """研究线 9 因子的门禁结果（既有 factor_research 报告快照，非本卡重跑）。"""
    return _load_gate_file(GATE_TRACTOR_JSON)


def load_redradish() -> List[dict]:
    if not os.path.exists(REDRADISH_CSV):
        return []
    out = []
    with open(REDRADISH_CSV, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            out.append({
                "source": "终端",
                "id": row["id"].strip(),
                "name": row["name"].strip(),
                "kind": row["cls"].strip(),
                "badge": row["badge"].strip(),
                "definition": row["summary"].strip(),
                # 出处写**仓内相对路径**：总表要出仓，写 D:\智选股\... 会漏本机目录结构
                # （红线 R07；102 的门禁一上线就抓到这一条）。
                "evidence": "%s L%s · `FACTOR-REGISTRY.md`（终端仓）"
                            % (row["section"].strip(), row["line"].strip()),
                "in_score": False,
                "params": "",
            })
    return out


def _params_text(spec) -> str:
    if not spec.params:
        return "—"
    return ", ".join("%s=%g" % (k, v) for k, v in sorted(spec.params.items()))


def catalog_rows() -> List[dict]:
    """13 个上游因子（引擎 4 + 研究线 9）+ 终端 94 条。"""
    gate = load_gate()
    gate_tr = load_gate_tractor()
    rows: List[dict] = []

    for spec in factor_lib.all_factors():
        g = gate.get(spec.name, {})
        passed = (g.get("gate") or g.get("verdict")) == "通过"
        exited = getattr(spec, "exit_note", None)
        rows.append({
            "source": "引擎",
            "id": "CY-" + spec.name,
            "name": "%s（%s）" % (spec.label, spec.name),
            "kind": "技术因子",
            # 退出打分集只改 in_score 与定义里带【退出】，徽章不升级（退出 ≠ 判否，
            # 将来攒够干净证据仍可按流程回来，不该在这里封卷）
            "badge": "已验证" if passed else "未验证",
            "definition": (spec.describe + ("｜【退出】" + exited if exited else "")),
            "evidence": (g.get("evidence")
                         or "`src/quant/signals/factor_lib.py`；未过研究线 design/holdout 门禁 → 一律标未验证"),
            "in_score": bool(spec.in_score) and not exited,
            "params": _params_text(spec),
            "gate": g,
        })

    for spec in EXTERNAL_FACTORS:
        g = gate_tr.get(spec.name, {})
        passed = g.get("gate") == "通过"
        rows.append({
            "source": "研究线",
            "id": "TR-" + spec.name,
            "name": "%s（%s）" % (spec.label, spec.name),
            "kind": "技术因子",
            "badge": "已验证" if passed else "未验证",
            "definition": spec.describe,
            "evidence": "`%s` · %s；门禁见 `reports/factor_research_icir_*.csv`" % (
                spec.source_path, spec.source_symbol),
            "in_score": False,
            "params": _params_text(spec),
            "gate": g,
        })

    rows.extend(load_redradish())
    return rows


def summarize(rows: List[dict]) -> dict:
    from collections import Counter
    return {
        "total": len(rows),
        "by_source": dict(Counter(r["source"] for r in rows)),
        "by_badge": dict(Counter(r["badge"] for r in rows)),
    }


_MARK = {"已验证": "✅", "未验证": "⚠️", "负alpha": "❌", "判否": "⛔",
         "噪声": "〰️", "未上线": "🕗", "作废": "🗑", "非因子": "⚪"}


def render_markdown(rows: List[dict], gate_meta: Optional[dict] = None) -> str:
    s = summarize(rows)
    L: List[str] = []
    L.append("# 跨仓因子总表（三系统合并 · P2）\n")
    L.append("> 由 `scripts/build_factor_catalog.py` 生成，**不要手改**；改因子先改代码再重跑。\n"
             "> 机器校验：`python qs.py factor-selfcheck`（表 ↔ 代码一致性、徽章口径、门禁证据）。\n")
    L.append("## 一、汇总\n")
    L.append("| 来源 | 条数 |")
    L.append("|---|---|")
    for k in ("引擎", "研究线", "终端"):
        L.append("| %s | %d |" % (k, s["by_source"].get(k, 0)))
    L.append("| **合计** | **%d** |" % s["total"])
    L.append("")
    L.append("| 徽章 | 条数 | 含义 |")
    L.append("|---|---|---|")
    mean = {
        "已验证": "有 OOS/门禁证据且方向成立",
        "未验证": "有定义但没做过 OOS / 数据拿不到",
        "负alpha": "测出来方向是反的（负超额或负 t）",
        "判否": "过不了门槛，封卷",
        "噪声": "两段不同向，无稳定区分度",
        "未上线": "验证通过但不进排序（卡增量/强度层）",
        "作废": "数据段或口径已废弃",
        "非因子": "制度/机制/参数，不是因子",
    }
    for b in BADGES:
        L.append("| %s %s | %d | %s |" % (_MARK[b], b, s["by_badge"].get(b, 0), mean[b]))
    L.append("")

    if gate_meta:
        L.append("## 二、防过拟合门禁（研究线 design/holdout 纪律）\n")
        L.append("判据：`design_icir` 与 `holdout_icir` **同号** 且 `max(|d|,|h|) >= %.1f` 才算通过；"
                 "反号一律判过拟合。过不了门禁的因子，本表**不许**标「已验证」。\n" % GATE_MIN_ABS_ICIR)
        L.append("| 区间 | 值 |")
        L.append("|---|---|")
        L.append("| 设计段 | %s |" % " ~ ".join(gate_meta.get("design", [])))
        L.append("| 留出段 | %s |" % " ~ ".join(gate_meta.get("holdout", [])))
        L.append("| 前瞻窗口 K | %s 交易日 |" % gate_meta.get("k", "—"))
        L.append("| 股票池 | %s 只 |" % gate_meta.get("plate", "—"))
        L.append("| 抽样日 | %s |" % gate_meta.get("generated_at", "—"))
        L.append("")
        L.append("**引擎 4 因子（本卡用研究线 ICFramework 真跑，不许放水）**\n")
        L.append("| 引擎因子 | 设计段 ICIR | 留出段 ICIR | 门禁 | 徽章 | 符号提醒 |")
        L.append("|---|---|---|---|---|---|")
        for r in rows:
            if r["source"] != "引擎":
                continue
            g = r.get("gate") or {}
            if not g:
                L.append("| %s | — | — | 未跑 | ⚠️ 未验证 | — |" % r["name"])
                continue
            L.append("| %s | %+.3f | %+.3f | %s | %s %s | %s |" % (
                r["name"], g.get("design_icir", float("nan")), g.get("holdout_icir", float("nan")),
                g.get("verdict", "—"), _MARK.get(r["badge"], ""), r["badge"],
                g.get("sign_note") or "—"))
        L.append("")
        L.append("**研究线 9 因子（既有 `factor_research` 报告快照，同一判据）**\n")
        L.append("| 研究线因子 | 设计段 ICIR | 留出段 ICIR | 门禁 | 徽章 |")
        L.append("|---|---|---|---|---|")
        for r in rows:
            if r["source"] != "研究线":
                continue
            g = r.get("gate") or {}
            if not g:
                L.append("| %s | — | — | 未跑 | ⚠️ 未验证 |" % r["name"])
                continue
            L.append("| %s | %+.3f | %+.3f | %s | %s %s |" % (
                r["name"], g.get("design_icir", float("nan")), g.get("holdout_icir", float("nan")),
                g.get("gate", "—"), _MARK.get(r["badge"], ""), r["badge"]))
        L.append("")

    L.append("## 三、引擎 4 因子（进打分集）\n")
    L.append("| 徽章 | 名称 | 参数 | 是否进打分 | 定义 |")
    L.append("|---|---|---|---|---|")
    for r in rows:
        if r["source"] != "引擎":
            continue
        L.append("| %s %s | %s | %s | %s | %s |" % (
            _MARK.get(r["badge"], ""), r["badge"], r["name"], r["params"],
            "是" if r["in_score"] else "否", r["definition"]))
    L.append("")

    L.append("## 四、研究线 9 因子（冻结契约，只收编不接管）\n")
    L.append("| 徽章 | 名称 | 参数 | 出处 | 定义 |")
    L.append("|---|---|---|---|---|")
    for r in rows:
        if r["source"] != "研究线":
            continue
        L.append("| %s %s | %s | %s | %s | %s |" % (
            _MARK.get(r["badge"], ""), r["badge"], r["name"], r["params"], r["evidence"], r["definition"]))
    L.append("")

    L.append("## 五、终端 94 条（只读对接，结论冻结不删条目）\n")
    L.append("| 徽章 | 编号 | 名称 | 类别 | 结论 | 出处 |")
    L.append("|---|---|---|---|---|---|")
    for r in rows:
        if r["source"] != "终端":
            continue
        L.append("| %s %s | %s | %s | %s | %s | %s |" % (
            _MARK.get(r["badge"], ""), r["badge"], r["id"], r["name"], r["kind"],
            r["definition"], r["evidence"]))
    L.append("")
    L.append("【引擎】")
    L.append("")
    return "\n".join(L)


def dump_json(rows: List[dict], gate_meta: Optional[dict] = None) -> str:
    payload = {
        "version": "factor-catalog/1",
        "gate_rule": {"min_abs_icir": GATE_MIN_ABS_ICIR, "need_same_sign": True},
        "gate_meta": gate_meta or {},
        "summary": summarize(rows),
        "rows": rows,
    }
    return json.dumps(payload, ensure_ascii=False, indent=2)
