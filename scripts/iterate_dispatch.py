# -*- coding: utf-8 -*-
"""模型迭代调度（触发式）——「自动迭代」的第二条入口。

分工
----
  · 判断：日更链里的 check_prod_health.py 连续 N 天超额非正 / 命中率低
          → 在 signal_run.note 标 prod_model_degraded，并由 orchestrator 写
            data/flags/iterate_request.json（**只登记，不训练**）。
  · 执行：本脚本每天收盘后由 cron 调起，看到请求且不在冷却期 → 跑
            scripts/auto_iterate.py --once（冠军/挑战者制：挑战者留出段 IC
            须领先冠军 +0.02 才晋升，否则恢复冠军并归档挑战者）。
  · 常规：每周六 run_iterate.sh 无条件跑一轮（不看告警，按时体检）。

为什么不在日更链里直接训练
--------------------------
  训练要 1~2 小时（数据重建 + 特征重选调参 + LGB + XGB），塞进 17:05 的日更窗口
  会把当天名单挤掉——那是用户每天唯一要看的东西。判断与训练必须解耦。

冷却期
------
  默认 7 天只重训一次。理由：模型降级通常要连跌几天才会触发，天天重训既占机器，
  又等于在噪声上反复试错（与 auto_iterate 的 +0.02 门槛同源：宁可慢，不可乱换）。

用法
----
    python scripts/iterate_dispatch.py            # 有请求且过冷却期就跑一轮
    python scripts/iterate_dispatch.py --dry-run  # 只报告会做什么
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJ = HERE.parent
FLAG = PROJ / "data" / "flags" / "iterate_request.json"
RUNS = PROJ / "data" / "iterate_runs"
LAST_OK = PROJ / "data" / "flags" / "last_iterate_ok.txt"
LOGS = PROJ / "logs"
COOLDOWN_DAYS = int(os.environ.get("ITERATE_COOLDOWN_DAYS", "7"))
# 【2026-12-12】失败后的重试间隔：上次跑失败 ≠ 上次跑成功，不能按 7 天冷却算。
#   12-11 22:10 失败后，按旧逻辑要再等 7 天才重试，等于系统坏了也没人再碰它。
FAILED_RETRY_HOURS = float(os.environ.get("ITERATE_FAILED_RETRY_HOURS", "20"))
TIMEOUT = 6 * 3600

PY = PROJ / ".venv312" / "Scripts" / "python.exe"
if not PY.exists():
    PY = PROJ / ".venv" / "bin" / "python"      # Linux（服务器）
if not PY.exists():
    PY = PROJ / ".venv" / "Scripts" / "python.exe"
if not PY.exists():
    PY = Path(sys.executable)


def log(msg: str) -> None:
    print("[dispatch] " + msg, flush=True)


def days_since(ts: float) -> float:
    return (time.time() - ts) / 86400.0


def last_iterate_time() -> float | None:
    """最近一次**成功**迭代时间：先看 last_iterate_ok.txt，退回最新 run 目录 mtime"""
    try:
        return datetime.fromisoformat(LAST_OK.read_text(encoding="utf-8").strip()).timestamp()
    except Exception:
        pass
    if RUNS.exists():
        dirs = [d.stat().st_mtime for d in RUNS.iterdir() if d.is_dir()]
        if dirs:
            return max(dirs)
    return None


def daily_chain_running() -> bool:
    """有重活在跑就不要动模型：auto_iterate 会重建训练集、替换 pkl 与清单，
    与 signals/selection 并发会让选股读到半截模型（文件被覆盖的瞬间）；
    与另一个 auto_iterate 并发更糟——两个挑战者同时抢正式目录。
    宁可靠后一小时，也不能让当天名单出自一个正在被换掉的模型。"""
    for pat in ("scripts/orchestrator.py", "scripts/auto_iterate.py"):
        try:
            if subprocess.run(["pgrep", "-f", pat], capture_output=True,
                              timeout=10).returncode == 0:
                return True
        except Exception:
            continue   # 无 pgrep 的机器（Windows 本地）：本机日更与调度不并发，无需此闸
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description="模型迭代调度（事件触发）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true", help="忽略冷却期")
    a = ap.parse_args()

    LOGS.mkdir(parents=True, exist_ok=True)
    if not FLAG.exists():
        log("无迭代请求（data/flags/iterate_request.json 不存在）→ 不动作")
        return 0
    try:
        req = json.loads(FLAG.read_text(encoding="utf-8"))
    except Exception as e:
        log(f"请求文件损坏（{e}）→ 删除以免每天卡住")
        FLAG.unlink(missing_ok=True)
        return 0

    last = last_iterate_time()
    # 【2026-12-12】冷却期只对「上一次成功」生效；上一次是失败/中止的，按短间隔重试。
    last_failed = False
    try:
        if req.get("state") == "failed" and req.get("failed_at"):
            last_failed = True
            failed_ts = datetime.fromisoformat(req["failed_at"]).timestamp()
            if days_since(failed_ts) * 24 < FAILED_RETRY_HOURS and not a.force:
                log("上次迭代失败于 %s，重试间隔 %.1f 小时未到（阈值 %.1f）→ 本轮等待"
                    % (req["failed_at"], days_since(failed_ts) * 24, FAILED_RETRY_HOURS))
                return 0
    except Exception:
        pass
    if last and not a.force and not last_failed:
        gap = days_since(last)
        if gap < COOLDOWN_DAYS:
            log("请求=%s（%s）；但距上次成功迭代 %.1f 天 < 冷却 %d 天 → 本轮跳过，"
                "请求作废（明天若仍降级会重新登记）"
                % (req.get("reason", "?"), req.get("date", "?"), gap, COOLDOWN_DAYS))
            FLAG.unlink(missing_ok=True)
            return 0

    log("请求=%s（登记于 %s）；距上次成功迭代 %s"
        % (req.get("reason", "?"), req.get("requested_at", "?"),
           ("%.1f 天" % days_since(last)) if last else "无记录"))
    if daily_chain_running():
        log("日更链正在跑 → 本轮让位，请求保留，明天（或周六常规迭代）再执行")
        return 0

    log("→ 开始自动迭代")
    if a.dry_run:
        log("dry-run：将执行 %s scripts/auto_iterate.py --once" % PY)
        return 0
        return 0

    req["state"] = "inflight"
    req["started_at"] = datetime.now().isoformat(timespec="seconds")
    FLAG.write_text(json.dumps(req, ensure_ascii=False, indent=2), encoding="utf-8")

    logf = LOGS / ("iterate_%s.log" % datetime.now().strftime("%Y%m%d"))
    t0 = time.time()
    with open(logf, "ab") as out:
        out.write(("\n===== dispatch %s =====\n" % datetime.now().isoformat(timespec="seconds")).encode())
        out.flush()
        p = subprocess.Popen([str(PY), str(HERE / "auto_iterate.py"), "--once"],
                             cwd=str(PROJ), stdout=out, stderr=out,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            rc = p.wait(TIMEOUT)
        except subprocess.TimeoutExpired:
            p.kill()
            rc = 124
    el = time.time() - t0
    log(f"auto_iterate 退出码 {rc}，耗时 {el/60:.1f} 分钟，日志 {logf}")

    if rc == 0:
        LAST_OK.parent.mkdir(parents=True, exist_ok=True)
        LAST_OK.write_text(datetime.now().isoformat(timespec="seconds"), encoding="utf-8")
        FLAG.unlink(missing_ok=True)
        log("迭代完成 → 请求已清除，冷却期从今天重新计")
    else:
        req["state"] = "failed"
        req["failed_at"] = datetime.now().isoformat(timespec="seconds")
        req["exit_code"] = rc
        FLAG.write_text(json.dumps(req, ensure_ascii=False, indent=2), encoding="utf-8")
        log("迭代失败（rc=%s）→ 请求保留，明天再试（失败一律保留冠军，线上模型不受影响）" % rc)
        try:
            subprocess.run([str(PY), str(HERE / "notify.py"),
                            "合纵量化自动迭代失败", f"rc={rc}；详见 {logf}", "fail"], timeout=30)
        except Exception:
            pass
    return rc


if __name__ == "__main__":
    sys.exit(main())
