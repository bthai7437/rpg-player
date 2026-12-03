@echo off
rem Double-click this file to start the RPG Player home server.
chcp 65001 >nul
cd /d "%~dp0"
title RPG Player server
if not exist node_modules (
  echo Installing the tools the app needs. This takes a minute the first time...
  call npm install
)
if not exist dist\index.html (
  echo Building the app...
  call npm run build
)
node server\serve.mjs
echo.
echo The server has stopped.
pause
