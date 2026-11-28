#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""install-autostart.py — 把常驻守护装进「登录自启」，不需要管理员权限

为什么不用计划任务
------------------
注册 ONLOGON 计划任务必须提权（UAC 弹窗、要人点「是」），而 agent 的沙箱连
schtasks.exe 都拦，所以历史上这件事一直落成「请甲方双击某个 bat」。
启动文件夹不需要任何权限：当前用户写自己的 Startup 目录就行，登录时由 shell
执行，零弹窗、零确认。卡116 已验证这条路真能跑（2026-10-23 06:40 日志实证）。

装两项（互相独立，谁死了都不带对方走）
--------------------------------------
  board   → board_guard.py   8090 看板常驻 + 退避重启（卡121）
  system  → system_guard.py  引擎保活（每 5 分钟 tick）+ 每日 17:00 主链
            ↑ 这一项接管了原来需要管理员注册的两张计划任务：
              StockScopeEngine / QuantSystemDaily

⚠️ 这里装的是「**登录后**那条腿」。**登录前**那条腿（机器重启后没人登录也不断）
   由另一个脚本装：`python scripts/install-logon-guard.py`
   ⇒ 写 HKCU\\...\\CurrentVersion\\Run（免管理员，登录前就跑）
   ⇒ 两边都要装，才是无洞的。

编码是硬要求
------------
Windows 脚本宿主默认按 ANSI 读 .vbs，本仓路径含中文，写 UTF-8 会在登录时
静默烂掉 —— 表现就是「装了但从来没起过」，而且没有任何报错。所以：
                    .vbs 一律写成 UTF-16LE + BOM
写完必须回读校验（读得回来且关键行在），不许只信 write 的返回值。

用法
----
    python scripts/install-autostart.py            # 安装/覆盖全部
    python scripts/install-autostart.py --check    # 只检查装没装、内容对不对
    python scripts/install-autostart.py --remove   # 卸掉
    python scripts/install-autostart.py --only system   # 只装其中一项
"""
from __future__ import annotations

import argparse
import io
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE_DIR = ROOT / "scripts" / "autostart"

ENTRIES = [
    {
        "key": "board",
        "target": "hezong-board-8090.vbs",
        "template": "hezong-board-8090.vbs",
        "marker": "board_guard.py",
        "what": "8090 看板守护",
        "script": ROOT / "scripts" / "board_guard.py",
    },
    {
        "key": "system",
        "target": "hezong-system-guard.vbs",
        "template": "system-guard.vbs",
        "marker": "system_guard.py",
        "what": "引擎保活 + 每日 17:00 主链",
        "script": ROOT / "scripts" / "system_guard.py",
    },
]


def startup_dir() -> Path:
    appdata = os.environ.get("APPDATA")
    if not appdata:
        raise SystemExit("APPDATA 环境变量缺失，无法定位启动文件夹")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"


def target_of(entry: dict) -> Path:
    return startup_dir() / entry["target"]


def render(entry: dict) -> str:
    tpl = TEMPLATE_DIR / entry["template"]
    if not tpl.exists():
        raise SystemExit(f"模板不存在：{tpl}")
    text = io.open(tpl, encoding="utf-8").read()
    # 模板里是 {{ROOT}} 占位，换成真实仓根（带反斜杠的绝对路径）
    return text.replace("{{ROOT}}", str(ROOT))


def install_one(entry: dict) -> int:
    body = render(entry)
    dst = target_of(entry)
    dst.parent.mkdir(parents=True, exist_ok=True)
    # 红线：二进制写 + UTF-16LE + BOM。文本模式会把 \n 变成 \r\n（无害但会出假 diff），
    # 而编码错了是真故障。
    data = b"\xff\xfe" + body.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-16-le")
    with open(dst, "wb") as f:
        f.write(data)

    # 回读校验：能按 utf-16 解回来、关键行在、字节数对得上
    raw = dst.read_bytes()
    if not raw.startswith(b"\xff\xfe"):
        print(f"[FAIL] {entry['key']} 回读：缺 BOM，脚本宿主会按 ANSI 读，等于没装")
        return 1
    back = io.open(dst, encoding="utf-16").read()
    if entry["marker"] not in back:
        print(f"[FAIL] {entry['key']} 回读：没找到关键行 {entry['marker']}")
        return 1
    if str(ROOT) not in back:
        print(f"[FAIL] {entry['key']} 回读：没找到仓根 {ROOT}")
        return 1
    if len(raw) != len(data):
        print(f"[FAIL] {entry['key']} 回读：字节数与写入不一致")
        return 1

    print(f"[OK] 已装 {entry['key']}（{entry['what']}）：{dst}")
    print(f"     {len(raw)} 字节 · UTF-16LE · 守的是 {entry['script']}")
    return 0


def check_one(entry: dict) -> int:
    dst = target_of(entry)
    if not dst.exists():
        print(f"[MISS] {entry['key']}（{entry['what']}）未安装：{dst}")
        return 1
    raw = dst.read_bytes()
    try:
        back = io.open(dst, encoding="utf-16").read()
    except UnicodeError:
        print(f"[BAD] {entry['key']} 不是 UTF-16，登录时会静默失效")
        return 1
    ok = raw.startswith(b"\xff\xfe") and entry["marker"] in back and str(ROOT) in back
    print(f"[{'OK' if ok else 'BAD'}] {entry['key']}（{entry['what']}）· {len(raw)} 字节 · {dst.name}")
    if not ok:
        print("      内容不对（编码错或指向别的仓），重新跑一次安装即可")
        return 1
    for line in back.splitlines():
        s = line.strip()
        if s.startswith("script =") or s.startswith("py ="):
            print("      >", s)
    return 0


def remove_one(entry: dict) -> int:
    dst = target_of(entry)
    if dst.exists():
        dst.unlink()
        print(f"[OK] 已移除 {entry['key']}：{dst}")
    else:
        print(f"[--] {entry['key']} 本来就没装")
    return 0


def pick(only: str | None) -> list[dict]:
    if not only:
        return ENTRIES
    keys = {k.strip() for k in only.split(",") if k.strip()}
    unknown = keys - {e["key"] for e in ENTRIES}
    if unknown:
        raise SystemExit(f"未知条目：{','.join(sorted(unknown))}（可选：{','.join(e['key'] for e in ENTRIES)}）")
    return [e for e in ENTRIES if e["key"] in keys]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="登录自启安装器（免管理员）")
    ap.add_argument("--check", action="store_true", help="只检查是否已安装且内容正确")
    ap.add_argument("--remove", action="store_true", help="移除自启项")
    ap.add_argument("--only", default=None, help="只处理指定条目：board / system（可逗号分隔）")
    args = ap.parse_args(argv)

    entries = pick(args.only)
    rc = 0
    if args.check:
        for e in entries:
            rc |= check_one(e)
    elif args.remove:
        for e in entries:
            rc |= remove_one(e)
    else:
        for e in entries:
            rc |= install_one(e)
        print("     下次登录自动生效；本次想立刻生效就直接双击启动文件夹里那个 vbs。")
    return rc


if __name__ == "__main__":
    sys.exit(main())
