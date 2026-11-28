#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""alive_lock.py — 单实例锁 + 跨会话进程存活判活（合纵量化守护共用）

为什么单独成一个模块
--------------------
board_guard / system_guard / guard_link 三处都要判「某 pid 还活着吗」和「抢单实例锁」。
历史上这逻辑在三个文件里各写一份、慢慢漂移：board 先换成互斥体版、另两个还停在进程表
快照版，结果并发下还是各双起。集中到一处，三处 import 同一份，杜绝再漂。

判活为什么用「以 pid 命名的内核互斥体 HezongAlive-<pid>」
------------------------------------------------------
单实例锁和互保能不能生效，前提是「某 pid 还活着吗」这条判活足够可靠。试过两条路都翻车：

  · OpenProcess(目标进程)：本机实测对活着的 pythonw 竟返回 0 句柄，把「活着」误判
    成「死了」⇒ 单实例锁和互保双双失灵（board/system 各双起）。
  · CreateToolhelp32Snapshot 进程表扫描：只读快照、不打开目标进程，比 OpenProcess 稳，
    但并发抢锁（5 个 board 同时起）时偶发 false-negative，仍会漏判成死、造成双起。

互斥体这条路最稳：每个守护抢到锁后用 CreateMutexW 持有以自己 pid 命名的互斥体，
进程一死内核立即释放该对象，判活只需 OpenMutexW 看它还在不在——不打开目标进程、
不扫进程表，没有「偶发拿不到句柄 / 快照漏判」的坑。这是目前唯一 100% 可靠的判活。

跨会话可见性（当初双起的根因之一）
----------------------------------
命名互斥体默认落在「会话命名空间」。当初用 Local\\ 前缀，登录自启（启动文件夹 vbs）
与手动双击（bat）落在不同会话/命名空间时互不可见，于是两个都以为对方没起、各自上位。
这里用 **Global\\ 前缀**，跨会话可见；Local\\ 作兜底（创建/查找都两处都试），
所以无论同会话还是跨会话，持有方的互斥体都能被检查方 OpenMutexW 到。

互斥体找不到时怎么办（不轻易判死）
----------------------------------
若持有方创建互斥体失败（极端情况下 Global\\ 被环境拦），OpenMutexW 会找不到它。
此时不立刻判死，退回进程表快照兜底——快照说活就当活（宁可不拉起、绝不双起）。
这层兜底让「互斥体完全建不出来」这种极端情形也退化成「进程表扫描」行为（即过去
基本可用的版本），不会比之前更糟。
"""
from __future__ import annotations

import ctypes
import os
import time
from pathlib import Path

_ALIVE_MTX = None  # 本进程持有的存活互斥体句柄（进程退出由内核自动释放，无需手动关）
_READY = False     # 启动看门狗的就绪标志（take_lock 正常返回即算就绪）


def _mtx_names(pid: int) -> tuple[str, str]:
    """同 pid 的互斥体名，Global\\ 在前（跨会话可见），Local\\ 兜底。"""
    return ("Global\\HezongAlive-%d" % pid, "Local\\HezongAlive-%d" % pid)


def take_alive_mutex(pid: int) -> None:
    """持有以 pid 命名的存活互斥体。创建失败（环境拦 Global\\）就退回 Local\\，
    都失败则 _ALIVE_MTX=None（判活会走快照兜底，不会崩）。"""
    global _ALIVE_MTX
    k = ctypes.windll.kernel32
    for name in _mtx_names(pid):
        try:
            h = k.CreateMutexW(None, 1, name)  # bInitialOwner=1：本进程持有
        except Exception:
            h = None
        if h:
            _ALIVE_MTX = h
            return
    _ALIVE_MTX = None


def _pid_in_snapshot(pid: int) -> bool:
    """进程表快照兜底：pid 是否还在系统进程列表里。只读快照、不打开目标进程。"""
    if not pid:
        return False
    k = ctypes.windll.kernel32

    class PROCESSENTRY32(ctypes.Structure):
        _fields_ = [
            ("dwSize", ctypes.c_ulong),
            ("cntUsage", ctypes.c_ulong),
            ("th32ProcessID", ctypes.c_ulong),
            ("prDefaultHeapID", ctypes.c_void_p),
            ("th32ModuleID", ctypes.c_ulong),
            ("cntThreads", ctypes.c_ulong),
            ("th32ParentProcessID", ctypes.c_ulong),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", ctypes.c_ulong),
            ("szExeFile", ctypes.c_char * 260),
        ]

    pe = PROCESSENTRY32()
    pe.dwSize = ctypes.sizeof(PROCESSENTRY32)
    h = 0
    for _ in range(3):
        h = k.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
        if h not in (0, -1):
            break
    if h == 0 or h == -1:
        return False
    try:
        if not k.Process32First(h, ctypes.byref(pe)):
            return False
        while True:
            if pe.th32ProcessID == pid:
                return True
            if not k.Process32Next(h, ctypes.byref(pe)):
                break
        return False
    finally:
        k.CloseHandle(h)


def pid_alive(pid: int) -> bool:
    """Windows 下 pid 是否还活着（单实例锁 / 互保判死共用）。

    先试 OpenMutexW 看 HezongAlive-<pid> 互斥体在不在：
      · 拿到句柄 ⇒ 互斥体还在（持有方没死）⇒ 活着，立刻关句柄返回 True；
      · 返回 NULL 且最后错误是 ERROR_FILE_NOT_FOUND(2) ⇒ 持有方进程已死、内核释放了
        该对象 ⇒ 真死。
    两处命名空间都试不到（持有方没建出来 / 跨会话 Local\\ 隔断）⇒ 退回进程表快照兜底，
    绝不轻易判死（宁可不拉起、避免双起）。
    """
    if not pid:
        return False
    k = ctypes.windll.kernel32
    for name in _mtx_names(pid):
        h = k.OpenMutexW(0x1F0001, False, name)  # MUTEX_ALL_ACCESS
        if h:
            k.CloseHandle(h)
            return True
    return _pid_in_snapshot(pid)


def arm_startup_watchdog(timeout_sec: float = 15.0) -> None:
    """启动看门狗：take_lock 若迟迟不返回（疑似卡死在内核调用/文件 IO 上），
    到点强制退出本进程——绝不做「无锁、无心跳、无声」的惰性守护。

    2026-10-27 实测：开机自启 / 互保重拉 / 手动启动同秒并发时，抢锁输家偶尔卡死在
    写第一条日志之前——不持锁、不写心跳、不拉 node，纯占内存（当天 06:44 的 2+2、
    07:58 的 4 守护都是这模式），而且 Stop-Process 杀它还会连带真身。卡死点没有任何
    日志、无法定位，干脆上硬超时：主线程在 timeout 秒内没把锁流程走完（无论输赢），
    看门狗线程直接 os._exit(0)，惰性进程从此存活不过 timeout。
    守护线程 + os._exit：主线程就算卡在阻塞系统调用里（ctypes 调用会释放 GIL），
    本线程照样能跑、能杀全进程。故意不写日志——写日志走的文件 IO 可能正是卡点。
    """
    import threading

    def _watch() -> None:
        deadline = time.time() + timeout_sec
        while time.time() < deadline and not _READY:
            time.sleep(0.5)
        if not _READY:
            os._exit(0)

    threading.Thread(target=_watch, daemon=True).start()


def mark_ready() -> None:
    """take_lock 正常返回（无论抢到没抢到）后调用，解除启动看门狗。"""
    global _READY
    _READY = True


def take_lock(lock_file, deadline_sec: float = 2.0) -> bool:
    """单实例锁入口：武装启动看门狗 → 走真正的抢锁流程 → 无论结果都解除看门狗。

    看门狗只保护「锁流程卡死」这一种情形：抢锁正常返回（抢到或退出）即算就绪。
    """
    arm_startup_watchdog()
    try:
        return _take_lock_impl(lock_file, deadline_sec)
    finally:
        mark_ready()


def _take_lock_impl(lock_file, deadline_sec: float) -> bool:
    """单实例：磁盘锁文件 + O_EXCL 原子抢占 + HezongAlive-<pid> 互斥体判活。

    登录自启（启动文件夹 vbs）、手动双击（bat）、互保重拉——三种启动方式读写同一份
    磁盘锁文件，跨会话也共享，所以无论谁先起、起几次，每角色最终只活一个。

    顺序：先 O_EXCL 抢占（创建即写入我的 pid，原子），只有抢占失败（文件已存在）才去
    读对方 pid、用 HezongAlive-<pid> 互斥体判存活：
      · 对方活着 ⇒ 我退出（不双起）；
      · 锁存在但还没写 pid（对方正在抢占中）⇒ 不碰它，稍等重试，等对方写完；
      · 对方已死（崩溃/被杀留下的陈锁）⇒ 清掉后我上位。
    抢占成功后持有 HezongAlive-<pid> 互斥体，进程一死内核释放，下次判活立刻发现。
    """
    lock_file = Path(lock_file)
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.time() + deadline_sec
    while True:
        try:
            fd = os.open(str(lock_file), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                other = int((lock_file.read_text(encoding="utf-8") or "0").strip() or 0)
            except (ValueError, OSError):
                other = 0
            if other and pid_alive(other):
                return False
            if not other:
                # 锁存在但还没写 pid：对方正在抢占中，别动它，稍等重试
                if time.time() > deadline:
                    return False
                time.sleep(0.1)
                continue
            # 持有者已死：清陈锁后重试抢占
            try:
                lock_file.unlink()
            except OSError:
                pass
            if time.time() > deadline:
                return False
            time.sleep(0.1)
            continue
        # 关键顺序：**先创建存活互斥体、再写 pid**。
        # 保证「pid 一旦能被别的进程读到，Global\\/Local\\HezongAlive-<pid> 互斥体必然已存在」，
        # 彻底消除并发抢锁的残留窗口：后起方 O_EXCL 失败 → 读到对方 pid → 判活时，
        # 若互斥体还没建好、且进程表还没列出刚拉起的进程，会误判对方死了 → 删锁自己上位 → 双起
        # （v1.1.15 实测：board 拉的 system(824) 与 bat 直接起的 system(13940) 同毫秒抢锁，
        #  双双"守护启动"，就是因为 824 写完 pid 还没建互斥体、13940 的快照也没列到 824）。
        # 调成正序后：后起方读到有效 pid ⇒ 互斥体必在 ⇒ 判活必为活 ⇒ 退出不双起；
        # 若锁刚建、pid 还没写（对方 O_EXCL 之后、写 pid 之前的 1ms 内）⇒ 读到 pid=0 ⇒ 走上面
        # 「等它写完」分支，不会抢。
        take_alive_mutex(os.getpid())
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(str(os.getpid()))
        except OSError:
            try:
                os.close(fd)
            except Exception:
                pass
            return False
        return True


def release_lock(lock_file) -> None:
    """只在锁文件里写的是自己的 pid 时才删（互保重拉时别误删对方的锁）。"""
    lock_file = Path(lock_file)
    try:
        if lock_file.exists() and lock_file.read_text(encoding="utf-8").strip() == str(os.getpid()):
            lock_file.unlink()
    except OSError:
        pass
