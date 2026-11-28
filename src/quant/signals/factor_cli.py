# -*- coding: utf-8 -*-
"""因子总表子命令（任务卡 101 活3）。

`qs.py factor-selfcheck`  —— 表 ↔ 代码一致性自检（同 verify_factor_catalog.py）
`qs.py factor-catalog`    —— 重新生成 docs/因子总表.md + data/factor_catalog.json
"""

from __future__ import annotations

import os
import sys


def _signals_dir() -> str:
    return os.path.dirname(os.path.abspath(__file__))


def _src_dir() -> str:
    return os.path.dirname(os.path.dirname(_signals_dir()))


def _ensure_path():
    src = _src_dir()
    if src not in sys.path:
        sys.path.insert(0, src)
    root = os.path.dirname(src)
    if root not in sys.path:
        sys.path.insert(0, root)


def cmd_factor_selfcheck(args) -> int:
    """qs.py factor-selfcheck —— 因子总表自检。"""
    _ensure_path()
    sys.path.insert(0, _signals_dir())
    import verify_factor_catalog

    return verify_factor_catalog.main()


def cmd_factor_catalog(args) -> int:
    """qs.py factor-catalog [--check] —— 生成/校验因子总表。"""
    _ensure_path()
    root = os.path.dirname(_src_dir())
    script = os.path.join(root, "scripts", "build_factor_catalog.py")
    argv = ["build_factor_catalog.py"]
    if getattr(args, "check", False):
        argv.append("--check")
    g = {"__name__": "__main__", "__file__": script}
    code = compile(open(script, encoding="utf-8").read(), script, "exec")
    old = sys.argv
    sys.argv = argv
    try:
        exec(code, g)
    except SystemExit as e:
        return int(e.code or 0)
    finally:
        sys.argv = old
    return 0
