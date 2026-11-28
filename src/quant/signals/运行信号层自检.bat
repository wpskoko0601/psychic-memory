@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ============================================================
rem  量化系统 · 信号层自检（离线可跑）
rem  判据：S1 建表 / S2 as-of 硬断言 / S3 确定性 / S4 幂等
rem        S5 非交易日拒绝 / S6-S8 可成交标记 / S9 理由与因子核对
rem        S10 数据版本 / S11 断网可跑 / S12 因子可插拔 / S13 缓存
rem  报告：<项目根>\logs\signal_verify_<时间戳>.txt
rem ============================================================

set "PY=python"
where python >nul 2>nul || set "PY=py"
%PY% -c "import sys" >nul 2>nul || (
  echo [信号层] 找不到 Python，请先装好 Python 3.10+ 并确保 python 命令可用。
  exit /b 3
)

set "LOGDIR=%~dp0..\..\..\logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%"
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "STAMP=%%i"
if "%STAMP%"=="" set "STAMP=manual"

echo ============================================================
echo 量化系统 · 信号层自检
echo 项目根：%~dp0..\..\..
echo 报告  ：%LOGDIR%\signal_verify_%STAMP%.txt
echo ============================================================
echo.

%PY% "%~dp0verify_signals.py" --run-dir "%~dp0_verify_work" --report "%LOGDIR%\signal_verify_%STAMP%.txt"
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo [信号层] 全部判据通过。
) else (
  echo [信号层] 有判据没通过，请打开报告看明细：%LOGDIR%\signal_verify_%STAMP%.txt
)
exit /b %RC%
