# -*- coding: utf-8 -*-
"""研究线 · 真数据桥自检（verify-real-data-bridge-0.2.0）。

对应 real_data_bridge 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_real_data_bridge.py [--db data/quant_data.db]

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  R1  模块可导入、导出齐全（含三批诊断入口）
  R2  策略日收益可取、第0位为 NaN、长度>1
  R3  成本压力能出档位（不受基准缺失影响）
  R4  基准（代理）存在时归因如实返回数值 beta（非 None、非编造）
  R5  第二批诊断可跑（因子 OOS + 幸存者 + 留外闸）
  R6  第三批诊断可跑（执行磨损 + 组合敞口）
  R7  第四批参数治理登记账可跑（受控12 + 不受控常量）
"""

from __future__ import annotations

import os
import sys

try:
    from quant.research import real_data_bridge as b
except ImportError:
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    from quant.research import real_data_bridge as b


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def _db() -> str:
    here = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.dirname(os.path.abspath(__file__)))))
    return os.path.join(here, "data", "quant_data.db")


def main() -> int:
    print("=== verify_real_data_bridge (%s) ===" % b.REAL_DATA_BRIDGE_VERSION)
    all_ok = True
    db = _db()

    ok = all(hasattr(b, x) for x in {
        "strategy_daily_returns", "trades_from_db",
        "proxy_benchmark_returns", "diagnose_batch1",
        "diagnose_batch2", "diagnose_batch3", "diagnose_batch4"})
    all_ok &= _pass("R1 模块导入与导出齐全（含三批）", ok)

    if os.path.isfile(db):
        strat = b.strategy_daily_returns(db)
        all_ok &= _pass("R2 策略日收益可取且首点NaN",
                        (len(strat) > 1 and strat[0] != strat[0]),  # NaN != NaN
                        "len=%d" % len(strat))

        res = b.diagnose_batch1(db)
        cs = res.get("cost_stress", {})
        all_ok &= _pass("R3 成本压力出档位",
                        (isinstance(cs.get("brackets"), list)
                         and len(cs["brackets"]) == 5),
                        "brackets=%d" % len(cs.get("brackets", [])))

        a = res.get("attribution", {})
        # 代理基准存在：beta 应为数值（非 None、非编造）
        beta = a.get("beta")
        all_ok &= _pass("R4 基准存在→归因出数值beta",
                        isinstance(beta, (int, float)) and beta == beta,
                        "beta=%s" % beta)

        r2 = b.diagnose_batch2(db)
        oos = r2.get("oos_diagnostics", {})
        all_ok &= _pass("R5 第二批诊断可跑",
                        isinstance(oos.get("flags"), list)
                        and isinstance(r2.get("survivor_bias"), dict)
                        and isinstance(r2.get("oos_length_gate"), dict),
                        "oos_flags=%d" % len(oos.get("flags", [])))

        r3 = b.diagnose_batch3(db)
        ew = r3.get("execution_wear", {}).get("aggregate", {})
        all_ok &= _pass("R6 第三批诊断可跑",
                        isinstance(ew, dict) and ew.get("n_trades", -1) >= 0
                        and isinstance(r3.get("portfolio_diag"), dict),
                        "n_trades=%s" % ew.get("n_trades"))

        r4 = b.diagnose_batch4(db)
        reg4 = r4.get("param_governance", {}).get("register", {})
        st4 = reg4.get("stats", {})
        all_ok &= _pass("R7 第四批参数治理登记账可跑",
                        isinstance(reg4, dict)
                        and st4.get("n_controlled") == 12
                        and st4.get("n_uncontrolled") >= 1,
                        "controlled=%s uncontrolled=%s"
                        % (st4.get("n_controlled"), st4.get("n_uncontrolled")))
    else:
        all_ok &= _pass("R2 策略日收益可取且首点NaN", False, "db 不存在，跳过真库")
        all_ok &= _pass("R3 成本压力出档位", False, "db 不存在，跳过真库")
        all_ok &= _pass("R4 基准存在→归因出数值beta", False, "db 不存在，跳过真库")
        all_ok &= _pass("R5 第二批诊断可跑", False, "db 不存在，跳过真库")
        all_ok &= _pass("R6 第三批诊断可跑", False, "db 不存在，跳过真库")
        all_ok &= _pass("R7 第四批参数治理登记账可跑", False, "db 不存在，跳过真库")

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
