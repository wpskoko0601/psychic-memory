# -*- coding: utf-8 -*-
"""研究线 · 执行磨损自检（verify-execution-wear-0.1.0）。

对应 execution_wear 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_execution_wear.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  E1  模块可导入、导出齐全
  E2  隔夜跳空成交：买贵50bp/卖便宜30bp，加权40bp且显著
  E3  滑点档叠加：+5bp 滑点总磨损升至45bp
  E4  部分成交：partial=0.8 漏损暴露额 = 20% 名义额
  E5  异常 ref_price<=0 跳过不捏 0（返回 None）
"""

from __future__ import annotations

import sys

try:
    import quant.research.execution_wear as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.execution_wear as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def _build() -> list:
    trades = []
    for _ in range(5):
        trades.append({"ref_price": 100.0, "fill_price": 100.5,
                       "side": "buy", "notional": 1e6})
    for _ in range(5):
        trades.append({"ref_price": 100.0, "fill_price": 99.7,
                       "side": "sell", "notional": 1e6})
    return trades


def main() -> int:
    print("=== verify_execution_wear (%s) ===" % m.EXECUTION_WEAR_VERSION)
    all_ok = True

    ok = all(hasattr(m, x) for x in {"trade_wear_bps", "aggregate", "scenario_sweep"})
    all_ok &= _pass("E1 模块导入与导出齐全", ok)

    trades = _build()
    a = m.aggregate(trades, slippage_bps=0.0, partial_rate=1.0)
    all_ok &= _pass("E2 隔夜跳空磨损≈40bp且显著",
                    (a["avg_wear_bps"] is not None
                     and abs(a["avg_wear_bps"] - 40.0) < 1e-3
                     and abs(a["buy_wear_bps"] - 50.0) < 1e-3
                     and abs(a["sell_wear_bps"] - 30.0) < 1e-3
                     and a["significant"] is True),
                    "avg=%.2f buy=%.2f sell=%.2f" % (
                        a["avg_wear_bps"], a["buy_wear_bps"], a["sell_wear_bps"]))

    a5 = m.aggregate(trades, slippage_bps=5.0, partial_rate=1.0)
    all_ok &= _pass("E3 滑点+5bp 总磨损升至45bp",
                    abs(a5["avg_wear_bps"] - 45.0) < 1e-3,
                    "avg=%.2f" % a5["avg_wear_bps"])

    a8 = m.aggregate(trades, slippage_bps=0.0, partial_rate=0.8)
    all_ok &= _pass("E4 partial=0.8 漏损=20%名义额",
                    abs(a8["missed_exposure_notional"] - 2e6) < 1.0,
                    "missed=%.0f" % a8["missed_exposure_notional"])

    bad = [{"ref_price": 0, "fill_price": 10, "side": "buy", "notional": 1e6}]
    all_ok &= _pass("E5 异常 ref_price<=0 返回 None",
                    m.aggregate(bad)["avg_wear_bps"] is None)

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
