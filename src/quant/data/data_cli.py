# -*- coding: utf-8 -*-
"""数据层命令行入口（`qs.py data`）。

为什么要有这个文件
------------------
数据层的心脏（`trade_calendar` / `daily_snapshot` / `pool_registry` / `retention`）
早就写好了，而且各自都带 `main(argv)`，能独立跑。但它们在 CLI 层一直**没有入口** ——
`registry.py` 里 `data` 这条标着 `implemented=False`，于是：

  · 监控层心跳里 data 层恒 `skip`（`monitor_core.py` 的 `DATA_LAYER_TODO`）；
  · 想看日历覆盖只能 `python -m quant.data.trade_calendar` 或摸到源码目录去跑脚本；
  · 「数据层到底有没有接上」这件事，靠一句 TODO 文案在传达。

本文件把这层接进主命令。**故意不重写任何业务逻辑**：每个 action 只是把参数转发给
对应模块现成的 `main(argv)` —— 逻辑仍然只有一份，改了那边这边就跟着变，
不会出现「CLI 一套、脚本另一套」的分叉。

转发而不是重写，还有一层原因：那几个模块的 `main` 里带着各自的参数校验、
交易日判断、dedupe 策略。在 CLI 这里再写一遍，就是给未来制造第二处要同步改的地方。
"""

from __future__ import annotations

import shlex
from argparse import Namespace

LINE = "-" * 62

# action → (目标模块, 一句话说明, 例子)
ACTIONS = {
    "calendar": ("quant.data.trade_calendar",
                 "交易日历：建表 / 同步 / 查交易日 / 查月度完整性",
                 "qs.py data --action calendar --rest \"sync --year-span 1\""),
    "snapshot": ("quant.data.daily_snapshot",
                 "每日数据快照：版本化、可回查、可复现",
                 "qs.py data --action snapshot --rest \"from-db --date 2026-10-30\""),
    "pool": ("quant.data.pool_registry",
             "池注册表：标的池的唯一权威定义",
             "qs.py data --action pool --rest \"--build\""),
    "retention": ("quant.data.retention",
                  "数据保留：按规则清理旧产物（行情缓存 / 整库备份等）",
                  "qs.py data --action retention --rest \"--apply\""),
    "backup": ("quant.data.daily_backup",
               "每日整库一致性备份：VACUUM INTO + 能打开/表数一致校验 + 保留 7 份",
               "qs.py data --action backup"),
}


def _split_rest(raw: str | None) -> list[str]:
    """把 --rest 的一整串拆成 argv 列表。

    用 shlex 而不是 split(" ")：参数里带引号的路径（本仓路径就有空格）
    必须能被正确切分，否则传过去就散了。
    """
    if not raw:
        return []
    try:
        return shlex.split(raw)
    except ValueError:
        # 引号没配对：退回朴素切分，至少别让整条命令挂掉
        return raw.split()


def cmd_data(args: Namespace) -> int:
    """`qs.py data` 的实现：按 --action 转发到对应数据层模块。"""
    action = str(getattr(args, "action", None) or "").strip().lower()

    if action in ("", "help", "?"):
        _print_help()
        return 0

    if action not in ACTIONS:
        print("不认识的数据层动作：%s" % action)
        print("能用的：%s" % " / ".join(sorted(ACTIONS)))
        print("看用法：python qs.py data --action help")
        return 2

    module_name, desc, example = ACTIONS[action]
    try:
        from importlib import import_module
        module = import_module(module_name)
    except Exception as exc:  # 模块 import 失败要说清楚，别静默
        print("数据层模块载入失败（%s）：%s" % (module_name, exc))
        return 3

    main_fn = getattr(module, "main", None)
    if main_fn is None:
        print("数据层模块 %s 没有 main(argv) 入口，接不进主命令。" % module_name)
        return 3

    rest = _split_rest(getattr(args, "rest", None))
    print(LINE)
    print("数据层 · %s" % desc)
    print("转发：%s %s" % (module_name, " ".join(rest) or "(无参数，打印该模块帮助)"))
    print(LINE)

    # 退出码直接透传：各模块自己定义 0/1/2 的含义，这里不重新解释。
    try:
        return int(main_fn(rest) or 0)
    except SystemExit as exc:
        # 少数模块的 main 内部可能 sys.exit()，接住它转成返回码
        return int(exc.code or 0)
    except Exception as exc:
        print("数据层动作执行出错：%s: %s" % (type(exc).__name__, exc))
        return 3


def _print_help() -> None:
    print(LINE)
    print("数据层（`qs.py data`）能做的事")
    print(LINE)
    print("写法：python qs.py data --action <动作> --rest \"<该动作自己的参数>\"")
    print()
    print("--rest 里的参数原样转给对应模块，逻辑只有一份（不在这里重写）。")
    print()
    for name in sorted(ACTIONS):
        _, desc, example = ACTIONS[name]
        print("  %-10s %s" % (name, desc))
        print("             %s" % example)
    print()
    print("不给 --rest 时会打印该模块自己的帮助（参数怎么填看那个帮助）。")
    print(LINE)
