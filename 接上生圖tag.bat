@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 接上生圖tag（Google Drive）

rem 把專案裡的「生圖tag」資料夾用連結接到 Google Drive。不會刪除任何檔案。
set "LINK=%~dp0生圖tag"
set "CLOUD=G:\我的雲端硬碟\galgame_tags"
if not "%~1"=="" set "CLOUD=%~1"

fsutil reparsepoint query "%LINK%" >nul 2>&1
if not errorlevel 1 goto already

if exist "%CLOUD%\" goto merge
echo  找不到 %CLOUD%
echo  請把雲端硬碟裡的 galgame_tags 資料夾拖進這個視窗，再按 Enter。
set "CLOUD="
set /p "CLOUD=路徑: "
if not defined CLOUD goto nopath
set "CLOUD=%CLOUD:"=%"
if not exist "%CLOUD%\" goto nopath

:merge
if not exist "%LINK%\" goto makelink
echo  先把這台獨有的檔案補進雲端（同名檔案以雲端為準）...
robocopy "%LINK%" "%CLOUD%" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto copyfail
set "BK=生圖tag_backup_%RANDOM%"
ren "%LINK%" "%BK%"
if errorlevel 1 goto renamefail
echo  這台原本的資料夾改名為 %BK%

:makelink
mklink /J "%LINK%" "%CLOUD%" >nul
if errorlevel 1 goto linkfail
echo  完成！生圖tag 現在指向：%CLOUD%
goto end

:already
echo  生圖tag 已經接好了，不用再做。
goto end
:nopath
echo  沒有可用的路徑，已取消。請確認 Google Drive 已啟動並同步完成。
goto end
:copyfail
echo  [錯誤] 複製到雲端失敗，本機資料夾沒有變動。
goto end
:renamefail
echo  [錯誤] 無法改名，請關掉開著這個資料夾的程式再試。
goto end
:linkfail
echo  [錯誤] 建立連結失敗。原本的檔案在備份資料夾和雲端裡。
goto end

:end
echo.
pause
