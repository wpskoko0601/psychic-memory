@echo off
REM ===========================================================================
REM  量化系统 · 骨架验收（双击本文件即可，不需要懂命令行）
REM  改进版：结果同时写进 logs\最后检查结果.txt，窗口不会一闪就没。
REM ===========================================================================
chcp 936 >nul
setlocal
cd /d "%~dp0"

set "LOGDIR=%~dp0logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%" >nul 2>nul
set "LOGFILE=%LOGDIR%\最后检查结果.txt"

set "PYEXE="
if exist "%~dp0.venv\Scripts\python.exe" set "PYEXE=%~dp0.venv\Scripts\python.exe"
for %%P in ("C:\Program Files\Python314\python.exe" "C:\Program Files\Python313\python.exe" "C:\Program Files\Python312\python.exe" "C:\Program Files\Python311\python.exe" "C:\Program Files\Python310\python.exe" "D:\Python311\python.exe" "D:\Python\python.exe") do (
    if not defined PYEXE if exist %%P set "PYEXE=%%~P"
)
if not defined PYEXE (
    where python >nul 2>nul
    if not errorlevel 1 set "PYEXE=python"
)

if not defined PYEXE (
    echo [错误] 这台电脑上没找到 Python，检查没法运行。
    echo        需要装 Python 3.10 或更高版本后重试。
    echo.
    pause
    exit /b 9
)

echo 正在检查项目骨架，请稍候……
echo.
"%PYEXE%" "%~dp0check_layout.py" > "%LOGFILE%" 2>&1
set "RC=%ERRORLEVEL%"

type "%LOGFILE%"

echo.
echo ---------------------------------------------------------------------------
if "%RC%"=="0" (
    echo 结果：全部通过（退出码 0）。骨架已经归位。
) else (
    echo 结果：有未通过项（退出码 %RC%）。上面每一条 [FAIL] 下面都写着怎么修。
)
echo 完整结果已存成文件：%LOGFILE%
echo 这个窗口不会自己关掉，看完按任意键退出。
echo ---------------------------------------------------------------------------
pause >nul
exit /b %RC%
endlocal
