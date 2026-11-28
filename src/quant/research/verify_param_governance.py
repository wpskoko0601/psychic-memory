# -*- coding: utf-8 -*-
"""研究线 · 参数治理自检（verify-param-governance-0.1.0）。

对应 param_governance 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_param_governance.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  P1  模块可导入、导出齐全
  P2  受控账 12 项、契约型高优先级 3 项（与 param_guard 白名单一致）
  P3  偏离默认的字面硬编码能被标 need_review（绕过识别有效）
  P4  无硬编码场景不误报（bypass=0）
"""

from __future__ import annotations

import sys

try:
    import quant.research.param_governance as m
    import quant.core.param_guard as pg
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.param_governance as m
    import quant.core.param_guard as pg


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def _controlled():
    return [{"name": s.name, "zh": s.zh, "kind": s.kind,
             "writable": s.writable, "default": s.default} for s in pg.specs()]


def _uncontrolled():
    return [
        {"name": "DEFAULT_SLIPPAGE_BPS", "value": 5.0,
         "source": "cost_profile.py", "note": "未标定保守估计，不进守卫"},
        {"name": "ROUND_TRIP_FRAC", "value": 0.00202,
         "source": "core/cost_profile.py", "note": "真实口径冻结值"},
    ]


def main() -> int:
    print("=== verify_param_governance (%s) ===" % m.PARAM_GOVERNANCE_VERSION)
    all_ok = True

    ok = all(hasattr(m, x) for x in {"register", "diagnose"})
    all_ok &= _pass("P1 模块导入与导出齐全", ok)

    ctrl = _controlled()
    unc = _uncontrolled()
    reg = m.register(ctrl, unc, hardcodes=[])
    all_ok &= _pass("P2 受控12+契约3",
                    (reg["stats"]["n_controlled"] == 12
                     and reg["stats"]["n_contract_high"] == 3),
                    "ctrl=%d high=%d" % (
                        reg["stats"]["n_controlled"],
                        reg["stats"]["n_contract_high"]))

    hc = [{"name": "slippage_model", "value": '{"bps":5.0}',
           "file": "simulation_core.py"}]
    reg_hc = m.register(ctrl, unc, hardcodes=hc)
    all_ok &= _pass("P3 偏离硬编码标 need_review",
                    (reg_hc["stats"]["n_bypass_risk"] == 1
                     and reg_hc["bypass_risks"][0]["risk"] == "need_review"),
                    "bypass=%d" % reg_hc["stats"]["n_bypass_risk"])

    all_ok &= _pass("P4 无硬编码不误报",
                    reg["stats"]["n_bypass_risk"] == 0,
                    "bypass=%d" % reg["stats"]["n_bypass_risk"])

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
