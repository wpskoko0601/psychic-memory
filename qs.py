#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""量化系统 · 命令行入口

怎么用（两条命令就够）
----------------------
  查看系统现在什么情况：
      "C:\\Program Files\\Python314\\python.exe" qs.py status
  做一次骨架验收（逐项 PASS/FAIL）：
      "C:\\Program Files\\Python314\\python.exe" qs.py verify
  看有哪些子命令：
      "C:\\Program Files\\Python314\\python.exe" qs.py help

也可以直接双击项目根目录下的 run_skeleton_check.bat，效果与 verify 相同。

本文件的设计约定（很重要，别改坏）
----------------------------------
这个入口故意写得很薄，只做三件事：解析参数 → 查登记表 → 调用实现。
所有子命令**只在** src/quant/cli/registry.py 里登记一次，qs.py 不自己列一遍，
这样就不会出现「子命令在别处注册过、后来被人弄丢了」的问题。
要加子命令？去改 registry.py 的 COMMANDS，这个文件不用动。
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys
from pathlib import Path

# GBK 控制台修复
try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

# --- 让 qs.py 无论被谁、从哪里调用，都能找到自己的包 --------------------------
PROJECT_ROOT = Path(__file__).resolve().parent
SRC_DIR = PROJECT_ROOT / "src"
for candidate in (str(SRC_DIR), str(PROJECT_ROOT)):
    if candidate not in sys.path:
        sys.path.insert(0, candidate)

from quant import __version__                      # noqa: E402
from quant.cli import registry                     # noqa: E402
from quant.core.config import USER_CONFIG_NAME, TEMPLATE_NAME  # noqa: E402
from quant.core.logging_setup import setup_logging  # noqa: E402

EXIT_OK = 0
EXIT_CHECK_FAILED = 1      # 验收没通过
EXIT_NOT_READY = 2         # 用法不对，或这一层还没实现
EXIT_UNEXPECTED = 3        # 程序内部出错


def build_parser() -> argparse.ArgumentParser:
    """按登记表生成命令行解析器。"""
    parser = argparse.ArgumentParser(
        prog="qs.py",
        description="量化系统命令行入口（骨架版）。五层：数据层 / 信号层 / 组合与风控 / 执行层 / 监控与对账。",
        epilog="本次交付只保证 status、verify、help 三个子命令可用；其余层的子命令是预留登记位。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "-c", "--config",
        metavar="配置文件",
        default=None,
        help="指定配置文件路径。默认依次找 %s、%s。" % (USER_CONFIG_NAME, TEMPLATE_NAME),
    )
    parser.add_argument(
        "-v", "--verbose",
        action="store_true",
        help="输出更啰嗦的调试信息（排错时用）。",
    )
    parser.add_argument(
        "--version",
        action="version",
        version="量化系统 %s" % __version__,
    )

    subparsers = parser.add_subparsers(dest="command", metavar="子命令")

    # 逐个从登记表生成子命令的“壳”。实现函数自己去管自己的参数。
    for spec in registry.all_commands():
        sub = subparsers.add_parser(
            spec.name,
            help=spec.help,
            description=spec.help,
        )
        for option_name, option_help, needs_value in spec.options:
            if needs_value:
                sub.add_argument(option_name, metavar="值", default=None, help=option_help)
            else:
                sub.add_argument(option_name, action="store_true", help=option_help)

    return parser


def resolve_implementation(dotted: str):
    """把 "quant.cli.commands:cmd_status" 变成真正可调用的函数。"""
    module_name, _, func_name = dotted.partition(":")
    module = importlib.import_module(module_name)
    return getattr(module, func_name)


def main(argv=None) -> int:
    """主流程。返回退出码：0 正常，1 验收未过，2 用法/未实现，3 内部错误。"""
    parser = build_parser()
    args = parser.parse_args(argv)

    # 配置文件路径：命令行给的优先，其次是环境变量，最后交给系统默认顺序。
    if args.config:
        os.environ["QS_CONFIG"] = str(args.config)

    if not args.command:
        # 什么都没写：直接给帮助，别让人对着空白发呆。
        print("你没有指定子命令。下面是能用的子命令：\n")
        _run_command("help", args)
        print("\n例如： python qs.py status")
        return EXIT_NOT_READY

    return _run_command(args.command, args)


def _run_command(name: str, args) -> int:
    """查登记表并执行一个子命令。退出码由实现函数给出。"""
    spec = registry.find(name)
    if spec is None:
        print("没有这个子命令：%s" % name)
        print("能用的有：%s" % "、".join(registry.names()))
        return EXIT_NOT_READY

    if not spec.implemented:
        # 这是「已登记、未实现」的预留位。说清楚，不要假装成功。
        print("子命令 `%s` 属于「%s」，已在登记表中预留，但本次交付没有实现它。" % (name, spec.layer))
        print("原因：本次只交付项目骨架与系统蓝图，不包含任何业务逻辑。")
        print("现在能跑的只有：%s" % "、".join(registry.implemented_names()))
        print("先运行 `python qs.py help` 看看全貌，或 `python qs.py verify` 做骨架验收。")
        return EXIT_NOT_READY

    setup_logging(level="DEBUG" if args.verbose else "INFO", to_file=not args.verbose)

    try:
        handler = resolve_implementation(spec.impl)
    except (ImportError, AttributeError) as exc:
        # 登记表指向的实现找不到——这正是最该报出来的那种问题。
        print("[严重] 子命令 `%s` 登记的实现位置找不到：%s" % (name, spec.impl))
        print("       原因：%s" % exc)
        print("       修复：检查 src/quant/cli/registry.py 里这条 CommandSpec 的 impl 是否写对，")
        print("             并确认对应文件确实存在、没有改过名字。")
        return EXIT_UNEXPECTED

    try:
        return int(handler(args))
    except KeyboardInterrupt:
        print("\n已被你手动中断。")
        return EXIT_NOT_READY
    except Exception as exc:  # 兜底：出错也要把话说清楚，不要丢一堆看不懂的堆栈
        print("[严重] 执行 `%s` 时出错：%s: %s" % (name, type(exc).__name__, exc))
        print("       排错建议：加 -v 再跑一次看调试信息，例如 `python qs.py -v %s`。" % name)
        return EXIT_UNEXPECTED


if __name__ == "__main__":
    sys.exit(main())
