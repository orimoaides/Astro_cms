@echo off
rem Kumikae launcher for Windows. Double-click this file.
rem (This file is kept ASCII-only on purpose: non-ASCII text in a .bat can break on some code pages.)
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install the LTS version from https://nodejs.org/ and run this again.
  pause
  exit /b 1
)
node server.mjs %*
pause
