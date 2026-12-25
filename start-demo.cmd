@echo off
setlocal
cd /d "%~dp0"
if exist "stand-images.tar" (
  docker image load -i stand-images.tar
  if errorlevel 1 goto failed
  docker compose -p sirius-expert up --no-build --pull never -d --wait
) else (
  docker compose up --build -d --wait
)
if errorlevel 1 (
  goto failed
)
if not defined SIRIUS_API_PORT set SIRIUS_API_PORT=18080
if not defined SIRIUS_ADMIN_PORT set SIRIUS_ADMIN_PORT=8081
if not defined SIRIUS_MAIL_PORT set SIRIUS_MAIL_PORT=8025
echo API     http://localhost:%SIRIUS_API_PORT%/health
echo Admin   http://localhost:%SIRIUS_ADMIN_PORT%
echo Mail    http://localhost:%SIRIUS_MAIL_PORT%
echo USB     adb reverse tcp:%SIRIUS_API_PORT% tcp:%SIRIUS_API_PORT%
pause
exit /b 0
:failed
echo Check Docker Desktop, Linux containers and available ports.
pause
exit /b 1
