@echo off
setlocal
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Trepang2-Mod-Config.ps1"
if errorlevel 1 pause
