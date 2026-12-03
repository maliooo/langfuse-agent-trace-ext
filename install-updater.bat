@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0updater\install_win.ps1" %*
if /I not "%~1"=="--silent" pause
