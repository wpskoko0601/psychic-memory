# -*- coding: utf-8 -*-
"""watchdog.py —— 每日心跳核对（watchdog-0.1.0，2026-11-27）

为什么要有它
------------
告警只在「跑过之后出问题」时才发（orchestrator 判 FAIL 才调 notify）。
**cron 本身挂了 / 脚本卡死 / 服务器重启没恢复** 这三种事故，一条告警都不会有 ——
用户看到的只是「今天没有新名单」，而没人知道。这是最贵的一类故障：静默停摆。

做法的三条纪律
--------------
  · **只核对，不改数据**：读 `data/daily_run.json`（orchestrator 唯一产物），不重跑任何步骤；
  · **只在「该有而没有」时说话**：非交易日/未到检查时点 → 静默退出 0；有心跳且无 fail → 静默退出 0；
  · **同时落心跳**：每次运行都把结论写进 `data/flags/heartbeat.json`（页面/接口/巡检都能读）。

判定顺序
--------
  1. 今天是不是交易日（trade_calendar 表；查不到行 = 日历故障 → 同样告警）
  2. 是否已过检查时点（默认 19:05，日更 17:05 起、正常 30~60 分钟收口）
  3. daily_run.json 的 finished_at 是不是今天
  4. 今天跑过、但 fails 非空 → 不重复告警（orchestrator 已经发过，重复发只会训练用户忽略告警）
     只在「完全没有今日心跳」时发一条，kind=heartbeat（去重粒度按天，不会刷屏）

用法
----
    python scripts/watchdog.py                   # 常规（cron 19:10，交易日）
    python scripts/watchdog.py --force            # 无视时点，立刻核对一次（排障用）
    python scripts/watchdog.py --json             # 机读输出
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import subprocess
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUN_STATE = os.path.join(ROOT, "data", "daily_run.json")
FLAGS = os.path.join(ROOT, "data", "flags")
HEARTBEAT = os.path.join(FLAGS, "heartbeat.json")
DB = os.environ.get("QS_DB_PATH") or os.path.join(ROOT, "data", "quant_data.db")
NOTIFY = os.path.join(ROOT, "scripts", "notify.py")
PY = sys.executable or os.path.join(ROOT, ".venv", "bin", "python")

# 日更 17:05 起，实测 30~60 分钟收口；留足余量到 19:05
CHECK_AFTER = os.environ.get("WATCHDOG_AFTER") or "19:05"


def _today() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def is_trading_day(day: str) -> tuple[bool, str]:
    try:
        conn = sqlite3.connect(DB)
        try:
            row = conn.execute(
                "select is_open from trade_calendar where cal_date = ?", (day,)).fetchone()
        finally:
            conn.close()
    except Exception as exc:                        # noqa: BLE001
        return True, "日历库读不到（%s），按交易日处理" % type(exc).__name__
    if row is None:
        return True, "日历缺 %s 这一行（同步故障），按交易日处理" % day
    return bool(int(row[0])), ""


def read_run() -> dict:
    try:
        with open(RUN_STATE, "rb") as f:
            d = json.loads(f.read().decode("utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _notify(title: str, body: str) -> None:
    try:
        subprocess.run([PY, NOTIFY, "--title", title, "--body", body, "--kind", "heartbeat"],
                       timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:                               # noqa: BLE001 告警失败不改本脚本结论
        pass


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="每日心跳核对（watchdog-0.1.0）")
    ap.add_argument("--force", action="store_true", help="无视检查时点，立刻核对")
    ap.add_argument("--json", action="store_true", help="机读输出")
    a = ap.parse_args(argv)

    day = _today()
    now = datetime.now()
    status, note, alert = "OK", "", False

    trading, cal_note = is_trading_day(day)
    run = read_run()
    finished = str(run.get("finished_at") or "")
    run_day = str(run.get("run_date") or finished[:10] or "")
    has_today = (run_day == day) or finished.startswith(day)
    # daily_run.json 里没有独立的 fails 键（orchestrator 只写 steps + alerts），
    # 所以失败清单必须从 steps 的状态反推，不能读一个不存在的字段。
    fails = [n for n, e in (run.get("steps") or {}).items()
             if str((e or {}).get("status") or "").upper() == "FAIL"]

    if not trading:
        status, note = "CLOSED", "今日非交易日，无需心跳"
    elif not a.force and now.strftime("%H:%M") < CHECK_AFTER:
        status, note = "TOO_EARLY", "未到检查时点 %s（避免在日更跑动中误报）" % CHECK_AFTER
    elif not has_today:
        status = "STALE"
        last = finished or "（data/daily_run.json 不存在）"
        note = "今日 %s 是交易日，但日更没有心跳（最近一次 finished_at=%s）" % (day, last)
        if cal_note:
            note += "；" + cal_note
        alert = True
    else:
        skipped = [n for n, e in (run.get("steps") or {}).items()
                   if str((e or {}).get("status") or "").startswith("SKIP_")]
        status = "OK" if not fails else "DONE_WITH_FAIL"
        note = "心跳正常：finished_at=%s，fail=%s%s" % (
            finished, ",".join(fails) or "无",
            ("，skip=" + ",".join(skipped)) if skipped else "")
        # 【2026-11-27】有失败步骤时这里再报一次：orchestrator 自己的告警可能
        # 因为通道抖动没发出去（那段代码不重试、失败只落日志），心跳复核是第二道兜底。
        alert = bool(fails)

    hb = {"checked_at": now.strftime("%Y-%m-%dT%H:%M:%S"), "day": day,
          "status": status, "note": note,
          "run_finished_at": finished or None,
          "fails": fails,
          "alerted": alert}
    os.makedirs(FLAGS, exist_ok=True)
    try:
        with open(HEARTBEAT, "wb") as f:
            f.write(json.dumps(hb, ensure_ascii=False, indent=2).encode("utf-8"))
    except Exception:                               # noqa: BLE001
        pass

    if a.json:
        print(json.dumps(hb, ensure_ascii=False, indent=2))
    else:
        print("[watchdog] %s：%s" % (status, note))

    if alert:
        if status == "DONE_WITH_FAIL":
            _notify("合纵量化日更完成但有失败 %s" % day,
                    "心跳复核：finished_at=%s，失败步骤=%s。详见 logs/daily_%s.result.txt。"
                    % (finished, ",".join(fails), day.replace("-", "")))
        else:
            _notify("合纵量化日更停摆 %s" % day,
                    "今日是交易日但没有日更心跳（%s）。请检查 cron / run_daily.sh / logs/daily_%s.log。"
                    % (note, day.replace("-", "")))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
