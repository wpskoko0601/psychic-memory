# -*- coding: utf-8 -*-
"""研究线 · 样本外时长门槛自检（verify-oos-length-gate-0.1.0）。

对应 oos_length_gate 模块，一条判据一个 PASS/FAIL，直接跑：

    python verify_oos_length_gate.py

退出码：全部 PASS 返回 0，只要有一项 FAIL 返回 1。

判据
----
  L1  模块可导入、导出齐全
  L2  短样本外（18天<122）判不足且 short_by=104
  L3  短样本外能产出 flag（不可轻信）
  L4  够长样本外（130天>=122）判足够且 flag=None
"""

from __future__ import annotations

import sys

try:
    import quant.research.oos_length_gate as m
except ImportError:
    import os
    _SRC = os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))))
    if _SRC not in sys.path:
        sys.path.insert(0, _SRC)
    import quant.research.oos_length_gate as m


def _pass(name: str, ok: bool, detail: str = "") -> bool:
    tag = "PASS" if ok else "FAIL"
    line = "  [%s] %s" % (tag, name)
    if detail:
        line += " :: " + detail
    print(line)
    return ok


def main() -> int:
    print("=== verify_oos_length_gate (%s) ===" % "oos-length-gate-0.1.0")
    all_ok = True

    ok = all(hasattr(m, x) for x in {"evaluate", "flag_if_short"})
    all_ok &= _pass("L1 模块导入与导出齐全", ok)

    short = m.evaluate("2026-01-01", "2026-01-26", 18, min_oos_days=122)
    all_ok &= _pass("L2 短样本外判不足且差104天",
                    (short["enough"] is False and short["short_by_days"] == 104),
                    "enough=%s short_by=%d" % (short["enough"], short["short_by_days"]))
    all_ok &= _pass("L3 短样本外产 flag",
                    m.flag_if_short(short) is not None,
                    "flag=%s" % m.flag_if_short(short))

    long = m.evaluate("2026-01-01", "2026-07-10", 130, min_oos_days=122)
    all_ok &= _pass("L4 够长样本外判足够且 flag=None",
                    (long["enough"] is True and m.flag_if_short(long) is None),
                    "enough=%s flag=%s" % (long["enough"], m.flag_if_short(long)))

    print("=== %s ===" % ("ALL PASS" if all_ok else "HAS FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
