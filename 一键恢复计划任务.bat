@echo off
chcp 65001 > nul
rem ============================================================================
rem 一键恢复计划任务.bat  —— 需要管理员，双击运行，会弹 UAC 点「是」
rem
rem ⚠️【2026-11-04 更新：本文件已**不是恢复运转的唯一途径**，而且计划任务那条路
rem   实际上已经不用了。当前真实状态与正确做法见下：
rem
rem 【现状实查 2026-11-04】
rem   · QuantSystemDaily = Disabled（最后真跑 2026-10-16，错过 12 次）
rem     且触发器实际是「每周三 17:00」（与下面写的「每日 17:00」不符）
rem   · HezongEngineGuard = **表都不存在**（Get-ScheduledTask 查不到）
rem   ⇒ 这张表要注册它得提权，而**注册完也不是系统在用的那条路**。
rem
rem 【真正在跑的是这条免管理员的链（2026-10 就设计好了）】
rem   启动文件夹 vbs（**登录后**）→ system_guard.py / board_guard.py 常驻
rem     → 引擎 tick 每 5 分钟保活 + 每日主链在 17:00-23:59 窗口内跑一次
rem   两个守卫**互相拉起**（任一挂了另一个补上）。
rem   ⇒ 引擎与日更**不依赖计划任务**。
rem
rem 【本文件现在补的是「登录前那条腿」】
rem   HKCU\...\CurrentVersion\Run → system_guard.py（**登录前**就跑，免管理员）
rem   这一步**不需要管理员**，直接跑：
rem       python scripts\install-logon-guard.py
rem   它是幂等的（--check 只查、--remove 卸）。
rem   守卫：ui\scripts\probe-forward.mjs 的第 6 条断言守着它还在
rem     ⇒ 被人删了 / 路径变了 ⇒ 巡检红（不再依赖「记得装」）。
rem
rem 【下面 1/3 2/3 仍保留】注册计划任务只在「你确实想要 OS 级、不登录也跑的兜底」时才有必要；
rem   跑它需要管理员 + 会弹 UAC，且计划任务触发器只有分钟粒度（09:26 这类秒级窗口对不准）。
rem ============================================================================
setlocal
set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"

net session >nul 2>&1
if not "%errorlevel%"=="0" (
    echo 需要管理员权限，正在申请提权……
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

echo ============================================================
echo  1/3 启用每日主链计划任务 QuantSystemDaily
echo ============================================================
schtasks /Change /TN "QuantSystemDaily" /ENABLE
if errorlevel 1 (
    echo    [失败] 任务可能不存在。下面列出所有相关任务：
    schtasks /Query /FO TABLE | findstr /I "Quant System Hezong"
) else (
    echo    [OK] 已启用
)

echo.
echo ============================================================
echo  2/3 注册引擎保活开机任务 HezongEngineGuard（登录前就跑）
echo ============================================================
schtasks /Create /TN "HezongEngineGuard" /F ^
  /TR "\"%ROOT%\.venv\Scripts\pythonw.exe\" \"%ROOT%\scripts\system_guard.py\"" ^
  /SC ONSTART /RU "%USERNAME%" /RL HIGHEST /DELAY 0000:30
if errorlevel 1 (
    echo    [失败] 可能因为账户需要密码，或策略不允许 ONSTART 任务
) else (
    echo    [OK] 已注册（开机 30 秒后启动）
)

echo.
echo ============================================================
echo  3/3 核对状态
echo ============================================================
schtasks /Query /TN "QuantSystemDaily" /FO LIST | findstr /I "TaskName Status"
schtasks /Query /TN "HezongEngineGuard" /FO LIST | findstr /I "TaskName Status"
echo.
echo 完成。若上面两行都是 Ready / Running，则两条腿都接上了。
echo 登录自启（启动文件夹）仍然是兜底，不会被这里影响。
pause
