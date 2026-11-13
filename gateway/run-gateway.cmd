@echo off
cd /d "%~dp0"
if not defined DSH_GATEWAY_DATA set "DSH_GATEWAY_DATA=D:\hyk_sort\dsh-lan"
if not defined BAOLUO_NODE set "BAOLUO_NODE=C:\Program Files\nodejs\node.exe"
set "DEWU_SERIALS=AIMVWGSWIJTSDIXS,2JLBB23C22000518"
if exist "%DSH_GATEWAY_DATA%\config\runtime.env" (
  "%BAOLUO_NODE%" --env-file="%DSH_GATEWAY_DATA%\config\runtime.env" dist\bin.js serve
) else (
  "%BAOLUO_NODE%" dist\bin.js serve
)
