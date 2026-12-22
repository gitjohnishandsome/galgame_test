@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 接上素材（Google Drive）

rem 把專案裡的 assets 資料夾，用「連結」接到 Google Drive 的素材資料夾。
rem 家裡電腦：把 assets 裡的素材搬進雲端，再接回來。
rem 筆電：雲端已經有素材，只把本機舊的 assets 改名備份，再接上。
rem 不會刪除任何檔案。

set "LINK=%~dp0assets"
if "%LINK:~-1%"=="\" set "LINK=%LINK:~0,-1%"
set "SYNC=bg cg chars bgm se items voice"

echo ==============================================
echo  接上素材：讓 assets 指向 Google Drive 資料夾
echo ==============================================
echo.
echo  建議先把 Google Drive 桌面版設成「鏡像檔案」，
echo  不要用「串流」，不然素材不會真的放在這台電腦裡。
echo.

rem 已經是連結就不用再做
dir /AL /B "%~dp0." 2>nul | findstr /X /I "assets" >nul
if not errorlevel 1 goto already

echo  請把 Google Drive 裡要放素材的資料夾貼在這裡，
echo  或直接把那個資料夾拖進這個視窗，再按 Enter。
echo  例如  G:\我的雲端硬碟\galgame_assets
echo  資料夾還不存在也沒關係，會自動建立。
echo.
set "CLOUD="
set /p "CLOUD=路徑: "
if not defined CLOUD goto nopath
set "CLOUD=%CLOUD:"=%"
if "%CLOUD:~-1%"=="\" set "CLOUD=%CLOUD:~0,-1%"
if not defined CLOUD goto nopath

echo %CLOUD%| findstr /B /I "http: https:" >nul
if not errorlevel 1 goto isurl
if not exist "%CLOUD%" mkdir "%CLOUD%"
if not exist "%CLOUD%" goto cantmake

rem 雲端資料夾裡有沒有東西？
set "CLOUDFULL="
dir /B "%CLOUD%" 2>nul | findstr "^" >nul
if not errorlevel 1 set "CLOUDFULL=1"

if not exist "%LINK%" goto makelink

rem ---- 本機已有真實的 assets 資料夾 ----
if defined CLOUDFULL goto backup

:movelocal
echo.
echo  雲端資料夾是空的，把本機素材搬進去（%SYNC%）...
for %%D in (%SYNC%) do call :moveone %%D
rem 剩下沒搬的（例如 音效）留在 assets_local，不會同步
set "LOCALNAME=assets_local"
if exist "%~dp0%LOCALNAME%" set "LOCALNAME=assets_local_%RANDOM%"
ren "%LINK%" "%LOCALNAME%"
if errorlevel 1 goto renamefail
echo  沒有搬進雲端的檔案留在 %LOCALNAME%\ 裡。
goto makelink

:backup
echo.
echo  雲端已有素材，先把本機有、雲端沒有的檔案補進雲端（不覆蓋任何現有檔案）...
for %%D in (%SYNC%) do call :mergeone %%D
set "BK=assets_backup_%RANDOM%"
echo.
echo  雲端資料夾已有內容，本機的 assets 先改名為 %BK% 備份。
ren "%LINK%" "%BK%"
if errorlevel 1 goto renamefail
goto makelink

:makelink
mklink /J "%LINK%" "%CLOUD%" >nul
if errorlevel 1 goto linkfail
echo.
echo  完成！assets 現在指向：
echo    %CLOUD%
echo.
echo  Google Drive 同步完成之後，另一台電腦也跑一次這個檔案就好。
echo  兩台都接好之前，先不要 commit 或 push 移除 assets 追蹤的那次改動。
goto end

:mergeone
if not exist "%LINK%\%1" goto :eof
robocopy "%LINK%\%1" "%CLOUD%\%1" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 echo  [警告] %1 補進雲端時有錯誤，請檢查。
goto :eof

:moveone
if not exist "%LINK%\%1" goto :eof
robocopy "%LINK%\%1" "%CLOUD%\%1" /E /MOVE /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 echo  [警告] %1 搬移時有錯誤，請檢查。
goto :eof

:already
echo  assets 已經是連結了，不用再接。
echo  目前指向：
dir /AL "%~dp0." 2>nul | findstr /I "assets"
goto end

:nopath
echo  沒有輸入路徑，已取消。
goto end

:isurl
echo.
echo  [錯誤] 這是網址，不是這台電腦上的資料夾路徑。
echo  請先安裝「Google Drive 桌面版」，登入後檔案總管會多一個磁碟（例如 G:）。
echo  在那個磁碟裡建立資料夾 galgame_assets，把它拖進這個視窗。
goto end

:cantmake
echo  [錯誤] 建不起這個資料夾：%CLOUD%
echo  請確認 Google Drive 已啟動、路徑沒有打錯。
goto end

:renamefail
echo  [錯誤] 無法改名 assets（可能有程式正在使用）。
echo  請先關掉遊戲、編輯器與資料夾視窗再重試。
goto end

:linkfail
echo  [錯誤] 建立連結失敗。
echo  若 Google Drive 是「串流」模式，請改成「鏡像檔案」再試一次。
goto end

:end
echo.
pause
