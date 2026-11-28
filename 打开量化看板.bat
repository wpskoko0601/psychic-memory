@echo off
chcp 65001 >nul
cd /d D:\量化系统
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set no_proxy=127.0.0.1,localhost,::1
set NO_PROXY=127.0.0.1,localhost,::1
if exist ".venv\Scripts\python.exe" (
    set "PY=.venv\Scripts\python.exe"
) else (
    set "PY=C:\Program Files\Python314\python.exe"
)
rem 【2026-10-27】第二套前端（dashboard.html）已彻底删除：唯一前端是 ui/（8090，
rem 巡检结论 / 双引擎对照 / 池口径都在它上面）。本 bat 只负责确认服务在跑并打开页面。
echo 检查看板服务（8090）...
"%PY%" -c "import socket,sys; s=socket.socket(); s.settimeout(0.6); sys.exit(0 if s.connect_ex(('127.0.0.1',8090))==0 else 1)"
if errorlevel 1 (
    echo 服务未启动，正在拉起...
    start "看板服务" /min "%PY%" scripts\board_guard.py
    for /l %%i in (1,1,30) do (
        "%PY%" -c "import socket,sys; s=socket.socket(); s.settimeout(0.6); sys.exit(0 if s.connect_ex(('127.0.0.1',8090))==0 else 1)" >nul 2>&1
        if not errorlevel 1 goto ready
        timeout /t 1 /nobreak >nul
    )
    echo.
    echo 服务没能在 30 秒内起来。看 ui\_cache\proxy-8090.log。
    pause
    exit /b 1
)
:ready
echo 打开看板 http://127.0.0.1:8090
start "" "http://127.0.0.1:8090"
