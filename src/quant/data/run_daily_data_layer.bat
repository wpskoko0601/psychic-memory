@echo off
chcp 65001 > nul
REM ============================================================================
REM  量化系统 · 数据层每日更新（交易日历 + 每日数据快照）
REM  用途：放进 Windows「任务计划程序」，每个交易日收盘后（例如 15:30）自动跑一次
REM  说明：本脚本只做数据层该做的事；选股/出名单仍由你现有的流程负责，
REM        名单产出后调用 daily_snapshot.py link 登记它用的是哪一版数据。
REM        实际逻辑在 run_daily_data_layer.py，此处仅负责 UTF-8 控制台与日志目录。
REM ============================================================================
setlocal
set "ROOT=%~dp0"
for %%I in ("%~dp0..\..\..") do set "ROOT=%%~fI\"
set "PY=C:\Program Files\Python314\python.exe"
set "LOGDIR=%ROOT%logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"

REM 让 Python 在中文 Windows 控制台里也按 UTF-8 输出
set PYTHONIOENCODING=utf-8

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd"') do set "TODAY=%%i"
set "LOG=%LOGDIR%\data_layer_%TODAY%.log"

echo ============================================================ >> "%LOG%"
echo [%DATE% %TIME%] 数据层每日更新开始 >> "%LOG%"

REM 委托给跨平台 Python 脚本，带上相同参数
"%PY%" "%~dp0run_daily_data_layer.py" --db "%ROOT%data\quant_data.db" --cache "%ROOT%data\cache" --patterns "_*.json" --key-prefix cache >> "%LOG%" 2>&1

echo [%DATE% %TIME%] 数据层每日更新结束 >> "%LOG%"
endlocal