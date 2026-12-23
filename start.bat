@echo off
title Riya Dance Dashboard
cd /d "%~dp0"
set "FOUND="
for %%P in ("%APPDATA%\uv\python\cpython-3.14.3-windows-x86_64-none\python.exe" "py -3" "python") do call :try %%P
if not defined FOUND (
  echo Python was not found. Install Python 3.11 or newer from https://www.python.org/downloads/ and run this again.
  pause
  exit /b 1
)
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep 2; Start-Process 'http://localhost:8765'"
if exist "%FOUND%" ("%FOUND%" server.py) else (%FOUND% server.py)
pause
exit /b

:try
if defined FOUND exit /b
if exist %1 (%1 -c "import sys;sys.exit(sys.version_info<(3,11))" >nul 2>&1) else (%~1 -c "import sys;sys.exit(sys.version_info<(3,11))" >nul 2>&1)
if not errorlevel 1 set "FOUND=%~1"
exit /b
