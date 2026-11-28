# -*- coding: utf-8 -*-
"""研究线 · 组合诊断自检（verify-portfolio-diag-0.1.0）。

对应 portfolio_diag 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_portfolio_diag.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  P1  模块可导入、导出齐全
  P2  坏组合（裸押行业+小盘+高波动）能抓出行业裸押
  P3  坏组合能抓出流动性风险（小盘占比>40%）
  P4  坏组合能抓出波动超标（偏离>20%）
  P5  健康组合（多行业+大盘+贴合波动）无任何误报 flag
"""

from __future__ import annotations

import random
import sys

try:
    import quant.research.portfolio_diag as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.portfolio_diag as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def main() -> int:
    print("=== verify_portfolio_diag (%s) ===" % m.PORTFOLIO_DIAG_VERSION)
    all_ok = True

    ok = all(hasattr(m, x) for x in {"industry_exposure", "market_cap_exposure",
                                     "vol_target_deviation", "drawdown_brake_sensitivity",
                                     "diagnose"})
    all_ok &= _pass("P1 模块导入与导出齐全", ok)

    rng = random.Random(5)
    bad = [{"code": "A%d" % i, "weight": 1 / 10, "industry": "半导体",
            "mkt_cap": 3e10} for i in range(10)]
    nav_bad = [float("nan")] + [rng.gauss(0, 0.03) for _ in range(120)]
    res_bad = m.diagnose(bad, nav_bad, target_vol=0.20, drawdown_line=0.10)

    all_ok &= _pass("P2 坏组合抓出行业裸押",
                    res_bad["industry"]["concentrated"] is True
                    and res_bad["industry"]["max_industry_weight"] > 0.5,
                    "max=%.2f" % res_bad["industry"]["max_industry_weight"])
    all_ok &= _pass("P3 坏组合抓出流动性风险",
                    res_bad["market_cap"]["liquidity_risk"] is True,
                    "small=%.2f" % res_bad["market_cap"]["small_cap_weight"])
    all_ok &= _pass("P4 坏组合抓出波动超标",
                    (res_bad["vol_target"]["deviation"] or 0) > 0.2,
                    "dev=%.2f" % (res_bad["vol_target"]["deviation"] or 0))

    good = [{"code": "A%d" % i, "weight": 1 / 10,
             "industry": ["银行", "食品", "医药", "能源", "制造"][i % 5],
             "mkt_cap": 2e11} for i in range(10)]
    nav_good = [float("nan")] + [rng.gauss(0, 0.0128) for _ in range(120)]
    res_good = m.diagnose(good, nav_good, target_vol=0.20, drawdown_line=0.10)
    all_ok &= _pass("P5 健康组合无误报 flag", len(res_good["flags"]) == 0,
                    "flags=%s" % res_good["flags"])

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
