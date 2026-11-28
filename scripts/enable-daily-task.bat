@echo off
rem ============================================================================
rem enable-daily-task.bat -- OPTIONAL. Re-enable the Windows task "QuantSystemDaily".
rem
rem YOU DO NOT NEED TO DOUBLE-CLICK THIS (card 121).
rem   The board service on port 8090 already carries a "daily guard": every weekday
rem   after 17:05 it checks whether today's auto_daily.bat has run, and spawns it if
rem   not. 8090 itself is kept alive by scripts\board_guard.py, which the logon
rem   autostart entry launches with no administrator rights and no UAC prompt.
rem   So the daily job runs without this file and without any scheduled task.
rem
rem Why the file still exists:
rem   Running a task at OS level (without anyone logged in / with the board down)
rem   is the only thing a scheduled task can do that the guard cannot. Enabling it
rem   restores that second leg. It needs admin rights, and the agent sandbox blocks
rem   schtasks.exe, so it can only be run by a human -- hence "optional", not
rem   "required".
rem
rem Context (card 120): the task was found Disabled on 2026-10-23; last real run
rem   2026-10-16 17:00, i.e. signals / portfolio / monitor / simulation / dashboard
rem   / online export had been idle for 5 trading days without any error message.
rem
rem ASCII only on purpose: cmd reads .bat in the OEM codepage.
rem ============================================================================
chcp 65001 >nul
setlocal

net session >nul 2>&1
if errorlevel 1 (
    echo [..] elevation required, asking for UAC ...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    if errorlevel 1 echo [FAIL] UAC refused or powershell unavailable.
    exit /b
)

echo ============================================================
echo  Re-enable scheduled task: QuantSystemDaily
echo ============================================================

schtasks /Change /TN "QuantSystemDaily" /ENABLE
set "RC=%errorlevel%"
echo.
if not "%RC%"=="0" (
    echo [FAIL] schtasks /Change returned %RC%
    echo        common causes: task deleted, or account password changed.
    echo        No action needed: the 8090 daily guard still fires auto_daily.bat at 17:05.
) else (
    echo [OK] task enabled.
)

echo.
echo ---- current state ----
schtasks /Query /TN "QuantSystemDaily" /FO LIST | findstr /I "TaskName Status Next"
echo.
pause
endlocal
