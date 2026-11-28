@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed.
  echo         Install the LTS version from https://nodejs.org and run this file again.
  start "" "https://nodejs.org"
  pause
  exit /b 1
)

if not exist "node_modules\.ad-monitor-ready" (
  echo First run: installing required files. This takes a few minutes...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :fail
  call npx playwright install chromium
  if errorlevel 1 goto :fail
  type nul > "node_modules\.ad-monitor-ready"
)

node src\open-browser.js %*
if errorlevel 1 goto :fail
echo.
echo This window will close in 5 seconds...
timeout /t 5 >nul
exit /b 0

:fail
echo.
echo [ERROR] Something went wrong. Check the messages above.
pause
exit /b 1
