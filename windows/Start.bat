@echo off
title Ghi am cuoc goi - giu cua so nay mo
set "OPTS="
:run
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" %OPTS%
if %errorlevel%==42 (
  set "OPTS=-NoBrowser"
  goto run
)
echo.
echo The app has stopped.
pause
