@echo off
rem Hezong board local service, port 8090 - card 116 / 121
rem ASCII-only on purpose: cmd reads this file in the OEM codepage.
setlocal
set PORT=8090

rem Since card 121 a resident guard (scripts\board_guard.py) keeps this port
rem occupied all day, so double-clicking this file is now the odd path: it would
rem fight the guard for the port and the window would flash and vanish.
rem Detect that and do the useful thing instead - open the board.
netstat -ano -p TCP | findstr /C:":%PORT%" | findstr /C:"LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [i] Port %PORT% is already serving - the board is up.
  echo     Opening http://localhost:%PORT%/ ...
  start "" "http://localhost:%PORT%/"
  exit /b 0
)

cd /d "%~dp0..\ui"
"C:\Users\Administrator\.workbuddy\binaries\node\current\node.exe" server\proxy.mjs
