@echo off
setlocal
cd /d "%~dp0"
set "shell=powershell.exe"
where.exe pwsh.exe >nul 2>&1 && set "shell=pwsh.exe"
%shell% -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-server.ps1"
if errorlevel 1 (
  echo Server start failed. Check Docker Desktop and port 8080.
  pause
  exit /b 1
)
pause
