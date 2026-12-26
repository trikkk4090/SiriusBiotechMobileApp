@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-server.ps1" -Synthetic
set "result=%errorlevel%"
pause
exit /b %result%
