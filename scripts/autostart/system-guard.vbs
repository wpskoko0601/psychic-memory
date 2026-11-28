' Hezong system guard - engine keepalive + daily 17:00 chain (logon autostart)
'
' THIS IS A TEMPLATE. Do not copy it by hand: run
'     python scripts\install-autostart.py
' which substitutes {{ROOT}} and writes the file into the Startup folder as
' UTF-16LE. UTF-16 matters: the script host reads .vbs as ANSI by default and a
' CJK path would come out garbled, silently failing at every logon.
'
' Why this exists: engine keepalive and the 17:00 daily chain used to live in
' two scheduled tasks, and registering a scheduled task needs UAC. So after
' every reboot the engine was down and the data never refreshed until somebody
' ran a command by hand. The Startup folder needs no privilege at all.
'
' The file only LAUNCHES the guard. The loop (tick every 5 min, daily chain once
' per day in the 17:00-23:59 window) lives in scripts\system_guard.py.

Option Explicit
Dim sh, fso, py, script
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

script = "{{ROOT}}\scripts\system_guard.py"

' Prefer the repo venv, then system interpreters. The guard is the only thing
' keeping the engine alive, so a missing interpreter must not be a silent no-op.
py = "{{ROOT}}\.venv312\Scripts\pythonw.exe"
If Not fso.FileExists(py) Then py = "C:\Program Files\Python314\pythonw.exe"
If Not fso.FileExists(py) Then py = "D:\Python311\pythonw.exe"

If fso.FileExists(script) And fso.FileExists(py) Then
  sh.Run """" & py & """ """ & script & """", 0, False
End If
