@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Scene Editor - close this window to quit

rem Find Python: try "python" first, then "py -3"
set "PY="
where python >nul 2>nul
if not errorlevel 1 set "PY=python"
if defined PY goto havepy
where py >nul 2>nul
if not errorlevel 1 set "PY=py -3"
:havepy
if defined PY goto run
echo.
echo Python was not found, so the editor cannot start.
echo Install Python 3 from https://www.python.org/downloads/
echo and tick "Add python.exe to PATH" during setup.
echo.
pause
exit /b 1

:run
rem Open the browser about 2 seconds later, after the server is up
start "" /min cmd /c "ping -n 3 127.0.0.1 >nul & start "" http://127.0.0.1:8010/tools/editor/index.html"

%PY% tools\editor_server.py
echo.
echo The editor server has stopped. If there is an error above, please copy it.
pause
