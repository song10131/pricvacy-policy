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

if not exist "tools\platform-tools\adb.exe" (
  echo Downloading Android platform-tools - adb, used to renew the phone IP...
  if not exist tools mkdir tools
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; try { Invoke-WebRequest -UseBasicParsing -Uri 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile 'tools\platform-tools.zip'; Expand-Archive -Force 'tools\platform-tools.zip' 'tools'; Remove-Item 'tools\platform-tools.zip' } catch { Write-Host ('[WARN] adb download failed: ' + $_.Exception.Message) }"
)

node src\open-browser.js --repeat --require-ip-change %*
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
