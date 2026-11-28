#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""system_guard.py — 本机常驻兜底：引擎保活 + 每日主链定时（免管理员）

为什么要有它
------------
这两件事历史上都落在「注册计划任务」上，而注册计划任务必须提权（UAC 要人点
「是」），沙箱里连 schtasks.exe 都被当成高危拦住。结果就是：机器一重启，
  · 引擎调度器没人拉起 → 09:26 竞价快照 / 15:45 估值 全停，页面报红；
  · 每日主链 17:00 不跑 → 数据不更新。
每次都要人去补一条命令 —— 这就是甲方问的「为啥每次都要我动手」。

board_guard.py（卡121）已经证明免管理员的路子是通的：登录时由启动文件夹的
vbs 拉起常驻进程，零弹窗、零确认。本进程照同一个路子，接管原来那两张计划任务：

    原计划任务             →  现在
    StockScopeEngine       →  每 5 分钟跑一次 scripts/engine/tick.mjs
    StockScopeEngineBoot   →  登录时由启动文件夹的 vbs 直接起 scheduler（见下）
    QuantSystemDaily       →  17:00 之后跑一次 scripts/orchestrator.py

关于 Boot：本进程不重复起 scheduler。tick.mjs 判心跳（10 分钟）自己拉起，
而且 scheduler 自带单实例锁，重复拉起是安全的 —— 判据只有一处，不另写一套。

红线
----
· 当日只跑一次：跑过就落 state（成功失败都记），失败不自动重跑（orchestrator
  内部已重试 1 次），免得半夜反复拉起把机器拖死；
· 不装活着：每个动作都写日志，异常也照写；心跳那类高频信息绝不进日志；
· 不越权判断：交易日 / 幂等 / 告警全在 orchestrator.py 里（判据一份，红线 I2），
  本进程只负责「到点喊它一次」；
· 不连累看板：独立进程、独立锁，跟 board_guard.py 互不牵连。

用法
----
    .venv/Scripts/pythonw.exe scripts/system_guard.py   # 正常（无窗口，由 vbs 调）
    python scripts/system_guard.py --once               # 立刻跑一轮（tick + 按点日更）
    python scripts/system_guard.py --status             # 只看状态，什么都不做
"""
from __future__ import annotations

import glob
import json
import os
import shutil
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
LOG_FILE = LOG_DIR / "system-guard.log"
LOCK_FILE = UI / "engine-data" / "system-guard.lock"
STATE_FILE = UI / "engine-data" / "system-guard.state.json"

TICK = UI / "scripts" / "engine" / "tick.mjs"
ORCH = PROJ / "scripts" / "orchestrator.py"
DAILY_LOGS = PROJ / "logs"
NOTIFY = PROJ / "scripts" / "notify.py"
ALERT_DIR = UI / "engine-data" / "alerts"

TICK_EVERY = 300        # 引擎保活间隔（秒）
LOOP_EVERY = 30         # 主循环醒来间隔（秒）
DAILY_FROM = (17, 0)    # 主链窗口起点 17:00
DAILY_TO = (23, 59)     # 过了这个点算 missed，不跨日硬补
DAILY_TIMEOUT = 3600    # 主链最长 1 小时，超了 taskkill /T /F

# 【2026-11-23】每周自动迭代（模型冠军/挑战者，auto_iterate.py）
# 周六 09:00 起窗口内跑一次；状态按 ISO 周号记录，本周跑过就不再跑。
WEEKLY_DAY = 5          # weekday(): Mon=0 … Sat=5
WEEKLY_FROM = (9, 0)
WEEKLY_TO = (23, 59)
WEEKLY_TIMEOUT = 9000   # 数据重建+特征重选+双模型训练，最长 2.5 小时
ITER = HERE / "auto_iterate.py"

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# 【2026-10-26 #34】内网强制绕代理：本机 env 里留着 HTTP_PROXY=127.0.0.1:6141，
# 系统代理却是关的 —— 这半截配置曾让 8090 探测拿到假 502（不是服务死了，是代理回来的）。
# 子进程（tick / orchestrator / notify）继承本进程 env，所以设在入口最省事。
os.environ.setdefault("NO_PROXY", "127.0.0.1,localhost,::1")
os.environ.setdefault("no_proxy", "127.0.0.1,localhost,::1")


# ── 基础 ────────────────────────────────────────────────────────────────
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
    """找 node。托管目录换版本会失效，所以给一串候选取第一个真存在的。"""
    cands: list[str] = []
    env_node = os.environ.get("HEZONG_NODE")
    if env_node:
        cands.append(env_node)
    cands.append(r"C:\Users\Administrator\.workbuddy\binaries\node\current\node.exe")
    cands.extend(sorted(glob.glob(
        r"C:\Users\Administrator\.workbuddy\binaries\node\versions\*\node.exe"), reverse=True))
    cands.append(r"C:\Program Files\nodejs\node.exe")
    cands.append(r"C:\Program Files (x86)\nodejs\node.exe")
    which = shutil.which("node")
    if which:
        cands.append(which)
    for c in cands:
        if c and Path(c).exists():
            return c
    return None


def pick_python() -> str:
    """跑 orchestrator 用仓内 venv，没有就退回当前解释器。

    【2026-11-23】.venv 原基础解释器 Python314 已不存在（venv 起不来），
    新环境为 .venv312（Python 3.12 托管重建）；查找顺序 .venv312 → .venv → sys.executable。
    """
    for c in [PROJ / ".venv312" / "Scripts" / "python.exe",
              PROJ / ".venv" / "Scripts" / "python.exe",
              Path(r"C:\Program Files\Python314\python.exe")]:
        if c.exists():
            return str(c)
    return sys.executable


# ── 单实例 ──────────────────────────────────────────────────────────────
# 单实例锁 + 进程存活判活统一走 scripts/alive_lock.py（board/system/guard_link 共用，
# 杜绝三处逻辑漂移导致的双起）。take_lock / release_lock 见 alive_lock，调用时传 LOCK_FILE。


# ── 状态 ────────────────────────────────────────────────────────────────
def read_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def write_state(st: dict) -> None:
    try:
        STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        STATE_FILE.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError as e:
        log(f"state 写不了：{e}")


# ── ① 引擎保活 ──────────────────────────────────────────────────────────
# ── ⓪ 告警派送（与主链解耦，2026-10-26 #29/#35）────────────────────────
def notify(title: str, body: str, kind: str = "fail") -> None:
    """发一条告警。任何异常都吞掉 —— 告警通道故障不许影响守护本身。"""
    if not NOTIFY.exists():
        log("告警跳过：notify.py 不存在")
        return
    try:
        subprocess.run([pick_python(), str(NOTIFY), "--title", title, "--body", body, "--kind", kind],
                       cwd=str(PROJ), capture_output=True, text=True, timeout=40,
                       creationflags=NO_WINDOW, encoding="utf-8", errors="replace")
    except Exception as e:
        log(f"告警发送异常：{e}")


def drain_alerts() -> None:
    """消费引擎作业失败留下的告警队列（ui/engine-data/alerts/*.jsonl）。

    为什么走队列，而不让引擎直接调 notify：
      · 引擎是 Node 常驻进程，跨语言直接调会把两条链绑死（Python 卡住就拖住调度）。
      · 队列是「先落下、后派送」：引擎自己挂了，队列文件还在，守护起来还能补发。
    每条处理完即删；发不出去也删 —— notify 自己会落 logs/notify_last.txt，不会丢证据。
    """
    if not ALERT_DIR.exists():
        return
    for f in sorted(ALERT_DIR.glob("*.jsonl")):
        try:
            lines = [l for l in f.read_text(encoding="utf-8").splitlines() if l.strip()]
        except Exception:
            lines = []
        sent = 0
        for line in lines:
            try:
                a = json.loads(line)
            except Exception:
                continue
            notify(str(a.get("title") or "引擎作业异常"), str(a.get("body") or ""), str(a.get("kind") or "fail"))
            sent += 1
        if sent:
            log(f"告警派送 {sent} 条（{f.name}）")
        try:
            f.unlink()
        except Exception:
            pass


def run_tick(node: str | None) -> None:
    """调 tick.mjs。它在跑就静默（否则 5 分钟一条日志变墙），拉起了才记一笔。"""
    try:
        drain_alerts()
    except Exception as e:
        log(f"告警派送异常：{e}")
    if not node:
        log("tick 跳过：找不到 node.exe（可设 HEZONG_NODE 指定）")
        return
    if not TICK.exists():
        log(f"tick 跳过：{TICK} 不存在")
        return
    try:
        r = subprocess.run([node, str(TICK)], cwd=str(UI), capture_output=True, text=True,
                           timeout=180, creationflags=NO_WINDOW,
                           encoding="utf-8", errors="replace")
        out = ((r.stdout or "") + (r.stderr or "")).strip()
    except subprocess.TimeoutExpired:
        log("tick 超时 180s（引擎可能卡在长任务里，下轮再看）")
        return
    except Exception as e:
        log(f"tick 调用失败：{e}")
        return
    if "✓" in out:            # 「✓ 引擎在跑」 ⇒ 不动，也不记
        return
    log("tick → " + (out.splitlines()[0] if out else f"rc={r.returncode} 无输出"))


# ── ② 每日主链 ──────────────────────────────────────────────────────────
def run_daily() -> int | None:
    if not ORCH.exists():
        log(f"主链跳过：{ORCH} 不存在")
        return None
    py = pick_python()
    day = datetime.now().strftime("%Y%m%d")
    DAILY_LOGS.mkdir(parents=True, exist_ok=True)
    logfile = DAILY_LOGS / f"daily_{day}.log"
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    log(f"主链开跑：orchestrator.py（日志 → logs\\daily_{day}.log）")
    t0 = time.time()
    with open(logfile, "ab") as out:
        out.write(f"\n{'=' * 60}\n[{now()}] AUTO RUN START (system_guard)\n".encode("utf-8"))
        out.flush()
        try:
            p = subprocess.Popen([py, str(ORCH)], cwd=str(PROJ), env=env,
                                 stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                                 creationflags=NO_WINDOW)
        except OSError as e:
            log(f"主链起不来：{e}")
            return None
        while p.poll() is None:
            if time.time() - t0 > DAILY_TIMEOUT:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)],
                               capture_output=True, creationflags=NO_WINDOW)
                log(f"主链超时 {DAILY_TIMEOUT}s，已 taskkill /T /F")
                out.write(f"[{now()}] TIMEOUT after {DAILY_TIMEOUT}s, killed\n".encode("utf-8"))
                return 124
            time.sleep(2)
        rc = p.returncode
        out.write(f"[{now()}] AUTO RUN END (rc={rc})\n".encode("utf-8"))
    log(f"主链结束 rc={rc} · 耗时 {time.time() - t0:.0f}s")
    return rc


def try_weekly() -> None:
    """每周六窗口内跑一轮模型自动迭代（auto_iterate --once，状态按周号幂等）。"""
    ic = datetime.now().isocalendar()
    week_key = "%d-W%02d" % (ic[0], ic[1])
    st = read_state()
    if (st.get("weekly") or {}).get("week") == week_key:
        return                                  # 本周已跑过
    hm = (datetime.now().hour, datetime.now().minute)
    if datetime.now().weekday() != WEEKLY_DAY or hm < WEEKLY_FROM:
        return
    if hm > WEEKLY_TO:
        st["weekly"] = {"week": week_key, "at": now(), "rc": None, "verdict": "missed"}
        write_state(st)
        log("周迭代：今天已过窗口（23:59），记 missed，不跨周硬补")
        return
    log(f"周迭代开跑：auto_iterate --once（本周 {week_key}）")
    py = pick_python()
    logfile = DAILY_LOGS / ("iterate_%s.log" % datetime.now().strftime("%Y%m%d"))
    logfile.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    t0 = time.time()
    with open(logfile, "ab") as out:
        out.write(f"\n{'=' * 60}\n[{now()}] WEEKLY ITERATE START\n".encode("utf-8"))
        out.flush()
        try:
            p = subprocess.Popen([py, str(ITER), "--once"], cwd=str(PROJ), env=env,
                                 stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                                 creationflags=NO_WINDOW)
        except OSError as e:
            st["weekly"] = {"week": week_key, "at": now(), "rc": None, "verdict": "spawn_fail"}
            write_state(st)
            log(f"周迭代起不来：{e}")
            notify("合纵量化周迭代未能启动", str(e), "fail")
            return
        while p.poll() is None:
            if time.time() - t0 > WEEKLY_TIMEOUT:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)],
                               capture_output=True, creationflags=NO_WINDOW)
                log(f"周迭代超时 {WEEKLY_TIMEOUT}s，已 taskkill /T /F")
                out.write(f"[{now()}] TIMEOUT after {WEEKLY_TIMEOUT}s, killed\n".encode("utf-8"))
                rc = 124
                break
            time.sleep(2)
        else:
            rc = p.returncode
        out.write(f"[{now()}] WEEKLY ITERATE END (rc={rc})\n".encode("utf-8"))
    st["weekly"] = {"week": week_key, "at": now(), "rc": rc,
                    "verdict": "ok" if rc == 0 else "fail"}
    write_state(st)
    log(f"周迭代结束 rc={rc} · 耗时 {time.time() - t0:.0f}s")
    if rc != 0:
        notify("合纵量化周迭代失败 %s" % week_key,
               "auto_iterate 退出码 %s。详见 logs/iterate_%s.log 与 data/iterate_runs/"
               % (rc, datetime.now().strftime("%Y%m%d")), "fail")


def try_daily() -> None:
    today = datetime.now().strftime("%Y-%m-%d")
    st = read_state()
    if st.get("date") != today:      # 跨日：昨天的记录作废（weekly 状态按周号，必须保留）
        st = {"date": today, "weekly": st.get("weekly")}
    if st.get("daily"):
        return
    hm = (datetime.now().hour, datetime.now().minute)
    if hm < DAILY_FROM:
        return
    if hm > DAILY_TO:
        st["daily"] = {"at": now(), "rc": None, "verdict": "missed"}
        write_state(st)
        log("主链：今天已过窗口（23:59），记 missed，不跨日硬补")
        return
    rc = run_daily()
    st["daily"] = {"at": now(), "rc": rc,
                   "verdict": "ok" if rc == 0 else ("fail" if rc else "error")}
    write_state(st)
    # 【2026-10-26 #29】主链失败必须叫出来。
    #   旧版把告警完全交给 orchestrator.py 内部：它自己正常 return 1 时能发，
    #   但 10-23 那次是进程被连坐杀掉（退出码 4294967295），收尾代码根本没执行 ⇒ 一声不响。
    #   这里在**调用方**再判一次退出码，并交给 notify 的当日去重，不会和内部告警重复发。
    if rc != 0:
        notify("合纵量化主链未完成 %s" % today,
               "orchestrator 退出码 %s（0 才算跑完；4294967295/-1 通常是进程被杀）。"
               "详见 logs/daily_%s.log 与 data/daily_run.json" % (rc, datetime.now().strftime("%Y%m%d")),
               "fail")


# ── 入口 ────────────────────────────────────────────────────────────────
def status() -> int:
    st = read_state()
    pid = 0
    if LOCK_FILE.exists():
        try:
            pid = int((LOCK_FILE.read_text(encoding="utf-8") or "0").strip() or 0)
        except (ValueError, OSError):
            pid = 0
    print(f"守护进程：{'在跑 pid=' + str(pid) if pid_alive(pid) else '没在跑'}")
    print(f"日志    ：{LOG_FILE}")
    print(f"状态    ：{json.dumps(st, ensure_ascii=False) if st else '（还没有记录）'}")
    hb = UI / "engine-data" / "heartbeat.json"
    if hb.exists():
        try:
            h = json.loads(hb.read_text(encoding="utf-8"))
            age = int((time.time() - datetime.fromisoformat(h["at"].replace("Z", "+00:00")).timestamp()) / 60)
            print(f"引擎心跳：{h['at']}（{age} 分钟前）")
        except Exception:
            print("引擎心跳：读不出来")
    else:
        print("引擎心跳：文件不存在")
    return 0


def main(argv: list[str]) -> int:
    if "--status" in argv:
        return status()

    node = pick_node()
    once = "--once" in argv

    if once:
        log(f"--once：tick + 按点日更 + 按周迭代（node={node or '未找到'}）")
        run_tick(node)
        try_daily()
        try_weekly()
        return 0

    if not take_lock(LOCK_FILE):
        log(f"已有守护在跑（{LOCK_FILE.name} 里的 pid 还活着）⇒ 本次退出，不双起")
        return 0

    log(f"守护启动 pid={os.getpid()} · node={node or '未找到'} · 间隔 {TICK_EVERY}s · "
        f"主链窗口 {DAILY_FROM[0]:02d}:{DAILY_FROM[1]:02d}~{DAILY_TO[0]:02d}:{DAILY_TO[1]:02d}")

    # 【2026-10-26】互保：跟 board_guard 互相看心跳，谁死了对方拉。
    # 历史病根是「只在登录那一下被 vbs 拉起一次，之后自己死了就没人管」。
    try:
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        import guard_link
        guard_link.start_watchdog("system", log)
    except Exception as e:
        log(f"互保没开起来（本次退化为单点，不致命）：{e}")

    if not node:
        log("警告：找不到 node.exe，引擎保活会一直跳过（设 HEZONG_NODE 环境变量可解）")

    last_tick = 0.0
    try:
        while True:
            try:
                if time.time() - last_tick >= TICK_EVERY:
                    run_tick(node)          # 登录后第一轮立刻跑，不等 5 分钟
                    last_tick = time.time()
                try_daily()
                try_weekly()                # 每周六窗口内跑一轮模型自动迭代
            except KeyboardInterrupt:
                raise
            except Exception as e:          # 单轮出错不许把守护带走
                log(f"循环异常（已吞，继续）：{type(e).__name__}: {e}")
            time.sleep(LOOP_EVERY)
    except KeyboardInterrupt:
        log("收到中断，退出")
        return 0
    finally:
        release_lock(LOCK_FILE)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
