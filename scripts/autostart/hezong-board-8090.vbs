' Hezong board 8090 - resident guard on logon (card 121)
'
' THIS IS A TEMPLATE. Do not copy it by hand: run
'     python scripts\install-autostart.py
' which substitutes {{ROOT}} and writes the file into the Startup folder as
' UTF-16LE. UTF-16 matters: the script host reads .vbs as ANSI by default and a
' CJK path would come out garbled, silently failing at every logon.
'
' The file only LAUNCHES the guard. The supervision loop and the backoff ladder
' live in scripts\board_guard.py, because Windows' script hosts cannot be run
' inside the agent sandbox (they are treated as LOLBins) while python can -- and
' an unverifiable supervisor is exactly how the board died unnoticed before.

Option Explicit
Dim sh, fso, py, script
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

script = "{{ROOT}}\scripts\board_guard.py"

' Prefer the repo venv, then system interpreters. Missing interpreter must not
' leave the board down, so the last resort is the old plain start.
py = "{{ROOT}}\.venv312\Scripts\pythonw.exe"
If Not fso.FileExists(py) Then py = "C:\Program Files\Python314\pythonw.exe"
If Not fso.FileExists(py) Then py = "D:\Python311\pythonw.exe"

If fso.FileExists(script) And fso.FileExists(py) Then
  sh.Run """" & py & """ """ & script & """", 0, False
ElseIf fso.FileExists("{{ROOT}}\scripts\start-board.bat") Then
  sh.Run """{{ROOT}}\scripts\start-board.bat""", 0, False
End If
