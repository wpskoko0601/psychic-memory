#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""install-logon-guard.py —— 补「登录前那条腿」：把 system_guard 挂进 HKCU\\...\\Run

【为什么需要它】2026-11-04 实查：
  · 计划任务 `QuantSystemDaily` = **Disabled**（最后真跑 2026-10-16，错过 12 次），
    触发器实际还是**每周三**（与项目注释「每日 17:00」不符）；
  · 开机任务 `HezongEngineGuard` = **表都不存在**（Get-ScheduledTask 查不到）；
  ⇒ 真正在跑的是「**启动文件夹 vbs**（登录后）→ system_guard.py / board_guard.py 常驻」那条链。
  ⇒ **唯一失效点 = 机器重启后没人登录** ⇒ 引擎不保活、17:00 主链不跑、数据不更新。

【为什么用 HKCU\\...\\Run】它是**当前用户**的开机自启位：
  · 写入**不需要管理员**（注册 HKLM 才要）⇒ 绕开 UAC 这道坎（本项目的历史包袱）；
  · **登录前**就跑（Run 项在用户 shell 起来之前由系统处理）⇒ 补上「不登录也不断」那条腿；
  · 幂等：同名项覆盖，不重复写。
  ⚠️ 边界：**Run 项在用户配置文件加载后、shell 起来前**执行 ⇒ 极早期环境变量可能不全
    （PATH / 工作目录）。所以命令行里**写死绝对路径**（venv pythonw + 脚本绝对路径），
    并且 system_guard.py 自己会用 `__file__` 定位 ROOT，不依赖 cwd。

【用法】
    python scripts/install-logon-guard.py            # 安装/更新（幂等）
    python scripts/install-logon-guard.py --check    # 只查状态，不改
    python scripts/install-logon-guard.py --remove   # 卸掉
"""
from __future__ import annotations

import argparse
import os
import sys
import winreg

# 让中文 Windows 控制台也能按 UTF-8 打印（避免 ✓/✗ 等字符在 GBK 下报错）
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
from pathlib import Path

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
VALUE_NAME = "HezongSystemGuard"
ROOT = Path(__file__).resolve().parent.parent


def pythonw() -> Path | None:
    """挑一个 pythonw.exe（优先项目 venv）。找不到就返回 None。"""
    cands = [
        ROOT / ".venv312" / "Scripts" / "pythonw.exe",
        ROOT / ".venv" / "Scripts" / "pythonw.exe",
        Path(r"C:\Program Files\Python314\pythonw.exe"),
        Path(r"D:\Python311\pythonw.exe"),
    ]
    for c in cands:
        if c.exists():
            return c
    return None


def script_path() -> Path:
    return ROOT / "scripts" / "system_guard.py"


def command_line() -> str | None:
    py = pythonw()
    sc = script_path()
    if py is None or not sc.exists():
        return None
    return f'"{py}" "{sc}"'


def read_current() -> str | None:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            val, _ = winreg.QueryValueEx(k, VALUE_NAME)
            return str(val)
    except FileNotFoundError:
        return None
    except OSError:
        return None


def do_install() -> int:
    cmd = command_line()
    if cmd is None:
        print("✗ 找不到 pythonw.exe 或 system_guard.py ⇒ 未写入（先修环境，别写半条命令）")
        return 2
    try:
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            winreg.SetValueEx(k, VALUE_NAME, 0, winreg.REG_SZ, cmd)
    except OSError as e:
        print(f"✗ 写入 HKCU\\{RUN_KEY}\\{VALUE_NAME} 失败：{e}")
        return 2
    print(f"✓ 已写入 HKCU\\{RUN_KEY}\\{VALUE_NAME}")
    print(f"    {cmd}")
    print("    作用：**登录前**拉起 system_guard.py（引擎保活 + 17:00 主链）⇒ 不依赖计划任务、不依赖有人登录")
    return 0


def do_remove() -> int:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            winreg.DeleteValue(k, VALUE_NAME)
    except FileNotFoundError:
        print("· 本来就没有这一项")
        return 0
    except OSError as e:
        print(f"✗ 删除失败：{e}")
        return 2
    print(f"✓ 已删除 HKCU\\{RUN_KEY}\\{VALUE_NAME}")
    return 0


def do_check() -> int:
    cur = read_current()
    want = command_line()
    print("=== 登录前那条腿（HKCU Run）===")
    if cur is None:
        print("  ✘ 没装 ⇒ 机器重启后若没人登录，引擎不保活、17:00 主链不跑")
    else:
        print(f"  ✓ 已装：{cur}")
        if want and cur != want:
            print(f"  ⚠️ 与当前代码期望不一致（期望 {want}）⇒ 建议重跑安装")
    print("\n=== 计划任务（历史遗留，理论上不该在用）===")
    for name in ("QuantSystemDaily", "HezongEngineGuard"):
        print(f"  · {name}: 见 PowerShell Get-ScheduledTask（本脚本不碰计划任务——注册它要 UAC）")
    print("\n=== 启动文件夹（登录后那条腿，已在位）===")
    sd = Path(os.environ.get("APPDATA", "")) / "Microsoft/Windows/Start Menu/Programs/Startup"
    for n in ("hezong-system-guard.vbs", "hezong-board-8090.vbs"):
        p = sd / n
        print(f"  {'✓' if p.exists() else '✘'} {n}")
    return 0 if cur else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="把 system_guard 挂进 HKCU Run（免管理员 · 登录前自启）")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--check", action="store_true", help="只查状态")
    g.add_argument("--remove", action="store_true", help="卸掉")
    a = ap.parse_args(argv)
    if a.check:
        return do_check()
    if a.remove:
        return do_remove()
    return do_install()


if __name__ == "__main__":
    sys.exit(main())
