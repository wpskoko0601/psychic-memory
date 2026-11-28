@echo off
REM ===========================================================================
REM  ����ϵͳ �� �Ǽ����գ�˫�����ļ����ɣ�����Ҫ�������У�
REM  �Ľ��棺���ͬʱд�� logs\�������.txt�����ڲ���һ����û��
REM ===========================================================================
chcp 936 >nul
setlocal
cd /d "%~dp0"

set "LOGDIR=%~dp0logs"
if not exist "%LOGDIR%" mkdir "%LOGDIR%" >nul 2>nul
set "LOGFILE=%LOGDIR%\�������.txt"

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
    echo [����] ��̨������û�ҵ� Python�����û�����С�
    echo        ��Ҫװ Python 3.10 ����߰汾�����ԡ�
    echo.
    pause
    exit /b 9
)

echo ���ڼ����Ŀ�Ǽܣ����Ժ򡭡�
echo.
"%PYEXE%" "%~dp0check_layout.py" > "%LOGFILE%" 2>&1
set "RC=%ERRORLEVEL%"

type "%LOGFILE%"

echo.
echo ---------------------------------------------------------------------------
if "%RC%"=="0" (
    echo �����ȫ��ͨ�����˳��� 0�����Ǽ��Ѿ���λ��
) else (
    echo �������δͨ����˳��� %RC%��������ÿһ�� [FAIL] ���涼д����ô�ޡ�
)
echo ��������Ѵ���ļ���%LOGFILE%
echo ������ڲ����Լ��ص������갴������˳���
echo ---------------------------------------------------------------------------
pause >nul
exit /b %RC%
endlocal
