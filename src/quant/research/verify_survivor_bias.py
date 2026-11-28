# -*- coding: utf-8 -*-
"""研究线 · 幸存者偏差自检（verify-survivor-bias-0.1.0）。

对应 survivor_bias 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_survivor_bias.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  S1  模块可导入、导出齐全
  S2  坏场景：覆盖缺口>10%（当前池排除退市票）
  S3  坏场景：幸存者偏差显著（被排除票收益系统性更低）
  S4  无偏差场景：当前池含全部票 → 不误报（significant=False）
"""

from __future__ import annotations

import sys

try:
    import quant.research.survivor_bias as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.survivor_bias as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def _pit():
    return [
        {"effective_date": "2023-01-01", "codes": ["A", "B", "C", "G", "H"]},
        {"effective_date": "2025-01-01", "codes": ["G", "H", "I", "J"]},
    ]


def _ret():
    return {"A": -0.20, "B": -0.25, "C": -0.15,
            "G": 0.10, "H": 0.12, "I": 0.08, "J": 0.09}


def main() -> int:
    print("=== verify_survivor_bias (%s) ===" % "survivor-bias-0.1.0")
    all_ok = True

    ok = all(hasattr(m, x) for x in {"coverage_gap", "bias_estimate", "diagnose"})
    all_ok &= _pass("S1 模块导入与导出齐全", ok)

    pit = _pit()
    ret = _ret()
    days = ["2023-06-01", "2024-01-01", "2025-06-01"]
    cur = ["G", "H", "I", "J"]  # A/B/C 退市被排除

    cov = m.coverage_gap(pit, cur, days)
    all_ok &= _pass("S2 坏场景覆盖缺口>10%",
                    cov["max_gap_frac"] > 0.1,
                    "max=%.2f" % cov["max_gap_frac"])

    bias = m.bias_estimate(pit, cur, ret, days)
    all_ok &= _pass("S3 坏场景幸存者偏差显著",
                    bias["significant"] is True and bias["mean_bias_bps"] < 0,
                    "mean_bps=%.1f" % (bias["mean_bias_bps"] or 0))

    cur2 = ["A", "B", "C", "G", "H", "I", "J"]  # 全含
    bias2 = m.bias_estimate(pit, cur2, ret, days)
    all_ok &= _pass("S4 无偏差场景不误报",
                    bias2["significant"] is False,
                    "sig=%s" % bias2["significant"])

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
