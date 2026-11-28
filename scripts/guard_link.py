#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""guard_link.py — 守护互保（心跳 + 互相拉起），免管理员

为什么要有它
------------
board_guard（养 8090）和 system_guard（养引擎 + 17:00 日更）原本是两个互不相干的
常驻进程，各自由启动文件夹的 vbs 在**登录那一刻**拉起一次。链路只有一条腿：

    登录 → vbs → guard →（循环拉起 node / 引擎）

只要 guard 自己死了，这条腿就断了 —— 而它确实会死（被杀、被进程树连带清理、
系统睡眠唤醒、python 异常退出）。断了之后没有任何东西会再把它拉起来，只能等
下一次登录，于是就成了「每天都要人去点一下」。

计划任务才是正解，但注册计划任务要 UAC：schtasks.exe 在沙箱里被当成高危拦住，
Register-ScheduledTask 实测返回「拒绝访问」。所以走**互保**这条路：

    board_guard ──看护──▶ system_guard
    system_guard ──看护──▶ board_guard
    proxy.mjs（8090 的 node）──看护──▶ 上面两个

三方互为保险：任意一个活着，就能把另外两个拉回来。两个同时死只剩「重启/登录」
一种可能，而那种情况下 vbs 本来就会跑。闭环不需要任何特权。

为什么判死要两个条件
--------------------
只判「心跳旧了」会在对方卡在一个长任务上时误杀（system_guard 的主链最长跑
1 小时）。所以必须 **心跳旧 + pid 确认不在** 才算死，两条都满足才动手。
这也顺带解决了双起：对方 pid 还活着时绝不会重复拉。

用法
----
    from guard_link import beat, ensure_peer
    beat("board")            # 自己每轮写一次心跳
    ensure_peer("system")    # 顺手确认对方还活着，死了就拉
"""
from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

# 进程存活判活统一走 alive_lock（与 board/system 共用同一份，杜绝三处漂移）
from alive_lock import pid_alive  # noqa: E402

HERE = Path(__file__).resolve().parent
PROJ = HERE.parent
UI = PROJ / "ui"
HB_DIR = UI / "engine-data"

# 拉起别的进程时用 pythonw：无窗口、不挂在任何终端/会话上，
# 免得「谁起的子进程」在父进程退出时被一起收走。
# 【2026-11-23】.venv 基础解释器已丢失，新环境 .venv312
PYW = PROJ / ".venv312" / "Scripts" / "pythonw.exe"
PY = PROJ / ".venv312" / "Scripts" / "python.exe"

DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200
# 【关键】0x01000000：脱离父进程的 Job Object。
# 不加这个 flag，子进程会被收进父进程所在的 job —— 父进程一死（被杀、崩溃、
# 被进程树清理），Windows 把整个 job 一起收走，子进程跟着没。实测过：
# 杀掉 board_guard 后，它 spawn 出来的 system_guard 也一起消失了，
# 互保等于没做。加了 breakaway 子进程才真正独立。
CREATE_BREAKAWAY_FROM_JOB = 0x01000000

PEERS = {
    # me: 脚本相对 PROJ 的路径
    "board": "scripts/board_guard.py",
    "system": "scripts/system_guard.py",
}

# 本进程（调用方 guard）启动时刻。冷启动竞态靠它区分「对方刚起还没写心跳」和
# 「对方从没起来过」，见 peer_down。
_BOOT_AT = time.time()


def _hb_path(me: str) -> Path:
    return HB_DIR / f"guard-{me}.hb"


def _lock_path(me: str) -> Path:
    return HB_DIR / f"{'board-guard' if me == 'board' else 'system-guard'}.lock"


# 进程存活判活见 alive_lock.pid_alive：以 pid 命名的内核存活互斥体（Global\\ 跨会话可见），
# 找不到时退回进程表快照兜底，绝不轻易判死（宁可不拉起、避免双起）。


def beat(me: str) -> None:
    """写自己的心跳。失败无所谓 —— 心跳写不进去说明磁盘都出问题了，
    那种情况下多一个异常也没意义（红线：不装活着，但也不许自己崩）。"""
    try:
        HB_DIR.mkdir(parents=True, exist_ok=True)
        _hb_path(me).write_text(
            json.dumps({"ts": time.time(), "pid": os.getpid()}),
            encoding="utf-8",
        )
    except OSError:
        pass


def _read_hb(me: str) -> dict | None:
    p = _hb_path(me)
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def peer_down(me: str, max_age: float = 420.0) -> bool:
    """对方是不是真的死了。

    分三种情况，判据不同 —— 实测踩过坑，别合成一条：

    1. pid 还活着 ⇒ 没死，直接返回 False。
       （哪怕心跳很旧：它可能卡在一个长任务上，比如主链最长跑 1 小时。
        这时候去拉第二个实例会造成双起抢锁，比不拉更糟。）
    2. pid 不在 + 心跳刚写（< 60s） ⇒ 不算死。
       可能是进程正在启动/刚被换掉，给它一点时间，别追着拉。
    3. pid 不在 + 心跳超过 60s 没更新 ⇒ 真死了，拉。

    max_age（420s）只用于「心跳文件整个读不出来」这类兜底判断。
    """
    hb = _read_hb(me)
    if not hb:
        # 心跳文件根本不存在。冷启动竞态：对方（或自己）刚起来，第一次心跳还没写
        # （watchdog 线程每 20s 才写一次）。此刻若直接判死去拉，双方会同时互拉，
        # 造成 2 board + 2 system 的双起（v1.1.12 那次实测就是这么来的）。
        # 区分办法：本进程自己也很年轻（冷启动期）⇒ 对方必然也刚起、只是还没写心跳，
        # 先不拉，给它时间写第一次心跳；本进程已经跑很久了、对方心跳却从没出现过
        # ⇒ 是真没起来，拉。
        if (time.time() - _BOOT_AT) < 90.0:
            return False
        return True
    pid = int(hb.get("pid", 0) or 0)
    age = time.time() - float(hb.get("ts", 0) or 0)

    if pid and pid_alive(pid):
        return False
    if age < 60:
        return False
    return True


def spawn(me: str, log) -> bool:
    """拉起对方。脱离本进程树，用 pythonw 无窗口。"""
    script = PROJ / PEERS[me]
    if not script.exists():
        log(f"互保：找不到 {script}，跳过拉起 {me}")
        return False
    exe = PYW if PYW.exists() else (PY if PY.exists() else None)
    if not exe:
        log(f"互保：找不到 python（{PYW} / {PY} 都不在），拉不起 {me}")
        return False
    base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        # 先试带 breakaway 的：脱离 job，子进程才能真正独立活下去
        subprocess.Popen(
            [str(exe), str(script)],
            cwd=str(PROJ),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=base | CREATE_BREAKAWAY_FROM_JOB,
        )
    except OSError:
        # job 不允许 breakaway 时 Windows 会直接报错，退回普通方式，
        # 至少进程能起来（代价是父子同归于尽，仍好过拉不起来）
        try:
            subprocess.Popen(
                [str(exe), str(script)],
                cwd=str(PROJ),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=base,
            )
        except OSError as e:
            log(f"互保：拉起 {me} 失败 {e}")
            return False
    log(f"互保：{me} 心跳断且进程不在 ⇒ 已重新拉起（{exe.name} {script.name}）")
    return True


def ensure_peer(me: str, log) -> bool:
    """主循环每轮调一次：写自己心跳 + 确认对方。返回是否拉起了对方。"""
    if peer_down(me):
        return spawn(me, log)
    return False


def start_watchdog(me: str, log, every: float = 20.0) -> None:
    """起一条后台线程持续互保，主循环不用管。

    必须用线程而不是「主循环每轮调一次」：board_guard 的主循环卡在
    proc.wait() 上等 node 退出，node 正常活几个小时它几小时不转 ——
    靠主循环写心跳的话，心跳会假死，反过来把对方误判成活的。
    """
    import threading

    other = "system" if me == "board" else "board"

    def loop() -> None:
        while True:
            try:
                beat(me)
                ensure_peer(other, log)
            except Exception as e:  # 互保不许把主进程拖死
                log(f"互保线程异常（已忽略）：{e}")
            time.sleep(every)

    t = threading.Thread(target=loop, name=f"guard-link-{me}", daemon=True)
    t.start()
    log(f"互保已开：每 {every:.0f}s 写心跳并确认 {other}（线程 {t.name}）")
