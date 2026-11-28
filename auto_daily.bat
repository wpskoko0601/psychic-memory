@echo off
chcp 65001 > nul
setlocal
set "ROOT=%~dp0"
if exist "%ROOT%.venv312\Scripts\python.exe" (
    set "PY=%ROOT%.venv312\Scripts\python.exe"
) else if exist "%ROOT%.venv\Scripts\python.exe" (
    set "PY=%ROOT%.venv\Scripts\python.exe"
) else (
    set "PY=C:\Program Files\Python314\python.exe"
)
if not exist "%PY%" (
    echo [%DATE% %TIME%] [FATAL] 找不到可用的 Python 解释器：.venv 与系统 Python314 均不存在
    exit /b 2
)
set "LOGDIR=%ROOT%logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
rem 【2026-10-26 #34】内网地址强制绕代理。
rem 本机存在 HTTP_PROXY=127.0.0.1:6141 的残留（系统代理是关的，只有进程级 env 还留着），
rem 曾导致 8090 探测拿到假 502。NO_PROXY 让 requests/urllib 对 127.0.0.1/localhost 直连。
set "NO_PROXY=127.0.0.1,localhost,::1"
set "no_proxy=127.0.0.1,localhost,::1"
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd"') do set "TODAY=%%i"
set "LOG=%LOGDIR%\daily_%TODAY%.log"
rem 主链在 scripts/orchestrator.py：交易日跳过 / 行情探活 / 幂等重试 / 状态落盘
rem data\daily_run.json / 兼容 result.txt / 收口 verify+build_gate / FAIL 告警。
rem 本文件只是薄壳（计划任务 QuantSystemDaily 与 8090 守门的入口都不用动）。
rem 【2026-11-04 P0·日历续期入口统一】ensure_calendar.py 已并入 orchestrator
rem 的前置步骤（CALENDAR），在交易日闸门之前执行并走既有 notify 告警。
rem 本文件不再重复跑 —— 否则「计划任务走 bat」与「开机守行走 orchestrator」
rem 仍是两个入口，且同日会同步两次。

echo ============================================================ >> "%LOG%"
echo [%DATE% %TIME%] AUTO RUN START (orchestrator) >> "%LOG%"
"%PY%" "%ROOT%scripts\orchestrator.py" >> "%LOG%" 2>&1
set "RC=%ERRORLEVEL%"
rem 【2026-11-04 P0·日更入口统一】池重建 / daily_snapshot / accuracy / retention 已并入
rem scripts/orchestrator.py 的 STEPS（POOL/SNAPSHOT/ACCURACY/BACKUP/RETENTION），
rem 本文件不再重复执行 —— 否则「计划任务走 bat」与「开机守行走 orchestrator」还是两个入口，
rem 且重复执行会多删一轮缓存、多打一次快照。此后**唯一入口 = orchestrator**。
echo [%DATE% %TIME%] AUTO RUN END (rc=%RC%) >> "%LOG%"
rem 【2026-10-26 #29】退出码非 0 必告警 —— 兜在最外层，连「orchestrator 被强杀、
rem 内部收尾代码没跑到」也算得进来（10-23 那次退出码 4294967295 就是这么静默过去的）。
rem notify.py 带当日去重，不会和 orchestrator 自己发的重复。
if not "%RC%"=="0" (
    "%PY%" "%ROOT%scripts\notify.py" --title "合纵量化主链未完成 %TODAY%" --body "auto_daily.bat 退出码 %RC%（0 才算跑完）。详见 logs\daily_%TODAY%.log 与 data\daily_run.json" --kind fail >> "%LOG%" 2>&1
)
endlocal
exit /b %RC%