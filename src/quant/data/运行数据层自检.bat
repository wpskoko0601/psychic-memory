@echo off
REM ===========================================================================
REM  量化系统 · 数据层自检（双击运行）
REM  为什么要用这个脚本：直接在命令行里跑 verify_data_layer.py，控制台默认是
REM  GBK 编码，脚本打印打勾符号时会直接崩掉（UnicodeEncodeError）。
REM  这里先把编码环境切成 UTF-8，再跑，就不会崩。
REM ===========================================================================
chcp 65001 >nul
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
cd /d "%~dp0"

set "PYEXE="
for %%P in ("C:\Program Files\Python314\python.exe" "C:\Program Files\Python313\python.exe" "C:\Program Files\Python312\python.exe" "C:\Program Files\Python311\python.exe" "C:\Program Files\Python310\python.exe" "D:\Python311\python.exe") do (
    if not defined PYEXE if exist %%P set "PYEXE=%%~P"
)
if not defined PYEXE (
    where python >nul 2>nul
    if not errorlevel 1 set "PYEXE=python"
)
if not defined PYEXE (
    echo [错误] 这台电脑上没找到 Python，自检没法跑。
    echo.
    pause
    exit /b 9
)

echo 正在跑数据层自检，共 17 条判据，请稍候……
echo.
"%PYEXE%" "%~dp0verify_data_layer.py"
set "RC=%ERRORLEVEL%"
echo.
echo ---------------------------------------------------------------------------
if "%RC%"=="0" (
    echo 结果：17 条判据全部通过。
) else (
    echo 结果：有未通过项，退出码 %RC%。
)
echo 完整报告已写到：%~dp0verify_report.txt
echo 这个窗口不会自己关，看完按任意键退出。
echo ---------------------------------------------------------------------------
pause >nul
exit /b %RC%
