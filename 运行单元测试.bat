@echo off
chcp 65001 > nul
rem ============================================================================
rem 运行单元测试.bat —— 成本 / 撮合 / 指标 三类纯函数的回归测试（巡检 #23）
rem
rem 为什么有这个东西：
rem   src/ 下面此前是零测试。滑点、涨跌停判定、Rank IC 这三处只要错一行，
rem   回测出来的收益就是"看着正常但算错"，而且不会有任何报错。
rem   30 条测试跑完约 0.2 秒，改完代码随手点一下就行。
rem
rem 依赖：pytest（已装）。没装的话先执行：
rem   .venv\Scripts\python.exe -m pip install pytest
rem ============================================================================
setlocal
set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"
cd /d "%ROOT%"

set "PY=%ROOT%\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"

echo 用 %PY% 跑 testpaths=tests …（pytest.ini 已配好 testpaths / pythonpath）
"%PY%" -m pytest
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
    echo [OK] 全部通过
) else (
    echo [FAIL] 有测试没过（退出码 %RC%）—— 先别跑回测，先修这里
)
pause
endlocal
