# -*- coding: utf-8 -*-
"""研究线 · 成本压力测试自检（verify-cost-stress-0.1.0）。

对应 cost_stress 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_cost_stress.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  C1  模块可导入、导出齐全
  C2  冻结档盈利、真实档收益下滑（摩擦吞噬利润，方向正确）
  C3  冲击档转亏（更狠成本下由盈转亏）
  C4  breakeven 落在 (冻结档, 冲击档) 之间，且接近真实口径（临界合理）
  C5  全亏损样本 breakeven 返回 None（不假装 0）
"""

from __future__ import annotations

import math
import random
import sys

try:
    import quant.research.cost_stress as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.cost_stress as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def main() -> int:
    print("=== verify_cost_stress (%s) ===" % m.COST_STRESS_VERSION)
    all_ok = True

    ok = all(hasattr(m, x) for x in {"stress", "DEFAULT_BRACKETS"})
    all_ok &= _pass("C1 模块导入与导出齐全", ok)

    rng = random.Random(11)
    N = 500
    g = [float("nan")] + [0.0004 + rng.gauss(0, 0.005) for _ in range(N)]
    to = [float("nan")] + [0.2] * N
    res = m.stress(g, to)
    rows = {r["label"]: r for r in res["brackets"]}

    r0 = rows["研究线冻结0.16%"]
    r1 = rows["执行真实0.202%"]
    r2 = rows["+冲击10bp"]
    all_ok &= _pass("C2 冻结档盈利且真实档收益<冻结档",
                    bool(r0["profitable"] and r1["profitable"]
                         and r1["total_return"] < r0["total_return"]),
                    "freeze=%.4f real=%.4f" % (r0["total_return"], r1["total_return"]))
    all_ok &= _pass("C3 冲击档转亏", bool(not r2["profitable"]),
                    "impact10 total_ret=%.4f" % (r2["total_return"]))

    be = res["breakeven_round_trip_frac"]
    ok = (be is not None and 0.0016 < be < 0.00302)
    all_ok &= _pass("C4 breakeven 落在合理区间(0.16%~0.302%)",
                    ok, "breakeven=%.4f%%" % (100 * (be or 0)))

    # 全亏损样本
    res_all = m.stress([float("nan"), -0.01, -0.01, -0.01])
    all_ok &= _pass("C5 全亏损样本 breakeven=None",
                    res_all["breakeven_round_trip_frac"] is None,
                    "breakeven=%s" % res_all["breakeven_round_trip_frac"])

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
