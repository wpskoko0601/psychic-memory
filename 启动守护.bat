@echo off
REM Hezong quant - guard launcher (cmd start, detached from caller)
REM Normally not needed: the two vbs files in the Startup folder start the
REM guards at logon, then board_guard / system_guard / proxy.mjs watch each
REM other and relaunch whatever dies. Use this only if the whole chain is down
REM and you do not want to log off.
REM 'start' is required: a direct call would leave the child on the caller's
REM process tree and it gets collected when the caller exits.

cd /d "%~dp0"

start "" /B "%~dp0.venv\Scripts\pythonw.exe" "%~dp0scripts\board_guard.py"
start "" /B "%~dp0.venv\Scripts\pythonw.exe" "%~dp0scripts\system_guard.py"

echo guards launched
timeout /t 3 >nul
