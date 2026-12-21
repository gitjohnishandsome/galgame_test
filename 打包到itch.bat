@echo off
chcp 65001 >nul
cd /d "%~dp0"
python tools\make_itch_zip.py %*
echo.
pause
