# -*- coding: utf-8 -*-
"""研究线 · 基准归因自检（verify-benchmark-attrib-0.1.0）。

对应 benchmark_attrib 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_benchmark_attrib.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  B1  模块可导入、导出齐全
  B2  真本事组：beta<1 且 alpha_ann>0 且 IR>0.5，verdict=真有 alpha
  B3  顺风车组：alpha_ann<=0，verdict=多半靠 beta
  B4  顺风车组能报信息比率不足 flag（不误报到真本事组）
"""

from __future__ import annotations

import random
import sys

try:
    import quant.research.benchmark_attrib as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.benchmark_attrib as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def _build(rng_seed: int):
    rng = random.Random(rng_seed)
    N = 250
    bench = [float("nan")] + [rng.gauss(0.0003, 0.01) for _ in range(N)]
    strat_alpha = [float("nan")] + [0.0005 + 0.6 * b + rng.gauss(0, 0.006)
                                     for b in bench[1:]]
    strat_beta = [float("nan")] + [1.2 * b + rng.gauss(0, 0.006)
                                    for b in bench[1:]]
    return bench, strat_alpha, strat_beta


def main() -> int:
    print("=== verify_benchmark_attrib (%s) ===" % m.BENCHMARK_ATTRIB_VERSION)
    all_ok = True

    ok = all(hasattr(m, x) for x in {"capm", "attribution", "diagnose"})
    all_ok &= _pass("B1 模块导入与导出齐全", ok)

    bench, strat1, strat2 = _build(9)
    d1 = m.diagnose(strat1, bench)
    a1 = d1["attribution"]
    all_ok &= _pass("B2 真本事组判 alpha",
                    (a1["beta"] is not None and a1["beta"] < 1.0
                     and a1["alpha_ann"] is not None and a1["alpha_ann"] > 0
                     and a1["information_ratio"] is not None
                     and a1["information_ratio"] > 0.5
                     and d1["verdict"] == "真有 alpha"),
                    "beta=%.2f alpha=%.1f%% IR=%.2f" % (
                        a1["beta"], a1["alpha_ann"] * 100,
                        a1["information_ratio"]))

    d2 = m.diagnose(strat2, bench)
    a2 = d2["attribution"]
    all_ok &= _pass("B3 顺风车组判 beta",
                    (a2["alpha_ann"] is not None and a2["alpha_ann"] <= 0
                     and d2["verdict"] != "真有 alpha"),
                    "alpha=%.1f%% verdict=%s" % (a2["alpha_ann"] * 100, d2["verdict"]))

    all_ok &= _pass("B4 顺风车组报IR不足、真本事组不误报",
                    (any("信息比率" in f for f in d2["flags"])
                     and not any("信息比率" in f for f in d1["flags"])),
                    "f2=%s f1=%s" % (d2["flags"], d1["flags"]))

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
