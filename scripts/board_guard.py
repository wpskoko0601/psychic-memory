#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""board_guard.py — 8090 看板常驻守护（卡121）

为什么要有它
------------
8090 不是「一个网页服务」，是两条随行链的基座：引擎调度管家（09:26 竞价快照
靠它）、日更守门（17:05 补跑）。以前 8090 的拉起只有一条腿 ——
登录时启动文件夹里的 vbs 跑一次 start-board.bat。node 一旦退出（崩、被杀、
手工重启时手滑），基座就没了，三条随行链同时失踪，且**没有任何地方会报警**。

甲方的诉求是不许再出现「双击某个 bat 才能恢复」。所以这个守护不依赖任何
需要管理员权限的东西：登录时 vbs 起它（启动文件夹，普通用户即可，UAC 零弹窗），
它负责把 node 一直养着。

为什么逻辑在 py 而不在 vbs
--------------------------
vbs 只能靠 wscript/cscript 跑，而这两个在沙箱里属 LOLBin，**压根没法当场验证**。
放 py 里就能真跑一遍：起 node → 杀掉 → 看它是不是自己回来。可验证优先。

用法
----
    .venv/Scripts/pythonw.exe scripts/board_guard.py     # 正常（无窗口，由 vbs 调）
    python scripts/board_guard.py                        # 调试（有控制台，日志同时打屏）

    PORT=8099 python scripts/board_guard.py              # 换端口（构造测试用）

退避
----
连续快速退出（存活 < 60 秒）时按 3 → 10 → 30 → 60 秒递增，最多到 60 秒；
活过 60 秒视为正常运行、计数归零。防的是「端口被占 → node 秒退 → 每 3 秒刷一条日志」。
连续 12 次快速失败就停手并写一条 ABORT（该人工看了，不许无限空转装活着）。

日志
----
ui/engine-data/logs/board-guard.log —— 只在「起来 / 退出 / 放弃 / 拉起」时写，
心跳那类每 60 秒一次的东西绝不进这个文件（否则日志变墙，等于没日志）。

单实例
------
锁文件 ui/engine-data/board-guard.lock 存 pid。已在跑就直接退出，
免得登录自启与手工双击各起一个，两个 node 抢 8090。
"""
from __future__ import annotations

import glob
import os
import socket
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

# 单实例锁 + 进程存活判活统一走 alive_lock（board/system/guard_link 共用，杜绝三处漂移）
from alive_lock import take_lock, release_lock, pid_alive  # noqa: E402

HERE = Path(__file__).resolve().parent
PROJ = HERE.parent
UI = PROJ / "ui"
LOG_DIR = UI / "engine-data" / "logs"
LOG_FILE = LOG_DIR / "board-guard.log"
LOCK_FILE = UI / "engine-data" / "board-guard.lock"
NODE_STDOUT = UI / "_cache" / "proxy-8090.log"
PROXY = UI / "server" / "proxy.mjs"

# 【2026-10-26 #34】内网强制绕代理（同 system_guard 的理由）
os.environ.setdefault("NO_PROXY", "127.0.0.1,localhost,::1")
os.environ.setdefault("no_proxy", "127.0.0.1,localhost,::1")

PORT = int(os.environ.get("PORT", "8090"))

# 连续快速退出的退避阶梯（秒）
BACKOFF = [3, 10, 30, 60]
HEALTHY_SECONDS = 60      # 活过这个时长算正常运行
MAX_FAST_FAILS = 12       # 连续快速失败这么多次就停手


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(msg: str) -> None:
    line = f"[{now()}] {msg}"
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass
    try:
        print(line, flush=True)
    except Exception:
        pass  # pythonw 下 stdout 是 None


def pick_node() -> str | None:
    """找 node。start-board.bat 里硬写的那个路径是 WorkBuddy 托管的，
    托管目录换版本就失效，所以这里给一串候选，取第一个真存在的。"""
    cands: list[str] = []
    env_node = os.environ.get("HEZONG_NODE")
    if env_node:
        cands.append(env_node)
    cands.append(r"C:\Users\Administrator\.workbuddy\binaries\node\current\node.exe")
    cands.extend(sorted(glob.glob(
        r"C:\Users\Administrator\.workbuddy\binaries\node\versions\*\node.exe"), reverse=True))
    cands.append(r"C:\Program Files\nodejs\node.exe")
    cands.append(r"C:\Program Files (x86)\nodejs\node.exe")
    import shutil
    which = shutil.which("node")
    if which:
        cands.append(which)
    for c in cands:
        if c and Path(c).exists():
            return c
    return None


def port_busy(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


# 单实例锁 + 进程存活判活统一走 scripts/alive_lock.py（board/system/guard_link 共用，
# 杜绝三处逻辑漂移导致的双起）。take_lock / release_lock 见 alive_lock，调用时传 LOCK_FILE。


def main() -> int:
    if not PROXY.exists():
        log(f"ABORT 找不到 {PROXY}，本机大概不是看板仓")
        return 2

    node = pick_node()
    if not node:
        log("ABORT 找不到 node.exe（候选路径全空，试 HEZONG_NODE 环境变量指定）")
        return 2

    if not take_lock(LOCK_FILE):
        log(f"已有守护在跑（{LOCK_FILE.name} 里的 pid 还活着）⇒ 本次直接退出，不双起")
        return 0

    log(f"守护启动 pid={os.getpid()} · node={node} · port={PORT} · cwd={UI}")

    # 【2026-10-26】互保：跟 system_guard 互相看心跳，谁死了对方拉。
    # 历史病根是「只在登录那一下被 vbs 拉起一次，之后自己死了就没人管」，
    # 于是每天都要人去点一下。计划任务要 UAC（schtasks 被拦、
    # Register-ScheduledTask 拒绝访问），所以走互保这条路。
    try:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import guard_link
        guard_link.start_watchdog("board", log)
    except Exception as e:
        log(f"互保没开起来（本次退化为单点，不致命）：{e}")

    fast_fails = 0
    adopting = False
    try:
        while True:
            # 【收养】端口已有服务就不硬拉：硬拉只会 EADDRINUSE 秒退，白白烧快速失败
            # 次数（12 次就 ABORT 自杀）。收养场景：上一任守护被连带杀掉后留下的孤儿
            # node、或人工临时起的看板。守护只监着端口——空了（服务死了）下一轮立即
            # 自己拉起接管，职责一点不少。2026-10-27 实测孤儿 node 占端口时，真身守护
            # 每 60s 白拉一个 node 连败 8 次，就差 4 次自杀，全是这种白耗。
            if port_busy(PORT):
                if not adopting:
                    log(f":{PORT} 已有服务在听 ⇒ 收养观察（不重复拉起，端口一空立即接管）")
                    adopting = True
                fast_fails = 0  # 端口被别人正常服务着不算我的失败，计数归零
                time.sleep(30)
                continue
            if adopting:
                log(f"收养的服务没了，接管 :{PORT}")
                adopting = False
            t0 = time.time()
            log(f"拉起 :{PORT}（node server/proxy.mjs）")
            env = dict(os.environ)
            env["PORT"] = str(PORT)
            NODE_STDOUT.parent.mkdir(parents=True, exist_ok=True)
            out = open(NODE_STDOUT, "ab")
            try:
                proc = subprocess.Popen(
                    [node, str(PROXY)],
                    cwd=str(UI), env=env,
                    stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except OSError as e:
                out.close()
                log(f"FAIL 起不来：{e}")
                proc = None
            else:
                try:
                    proc.wait()
                except KeyboardInterrupt:
                    log("收到中断，停掉 node 后退出")
                    proc.terminate()
                    try:
                        proc.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                    return 0
                finally:
                    out.close()

            lived = time.time() - t0
            rc = None if proc is None else proc.returncode
            log(f"node 退出（存活 {lived:.0f}s · 退出码 {rc}）")

            if lived >= HEALTHY_SECONDS:
                fast_fails = 0
                wait = BACKOFF[0]
            else:
                wait = BACKOFF[min(fast_fails, len(BACKOFF) - 1)]
                fast_fails += 1
                log(f"属快速退出，第 {fast_fails} 次，退避 {wait}s 后重启")
                if fast_fails >= MAX_FAST_FAILS:
                    log(f"ABORT 连续 {fast_fails} 次快速失败，停手等人工介入"
                        f"（先看 {NODE_STDOUT}；多半是 {PORT} 被别的进程占着）")
                    return 3
            time.sleep(wait)
    finally:
        release_lock(LOCK_FILE)


if __name__ == "__main__":
    sys.exit(main())
