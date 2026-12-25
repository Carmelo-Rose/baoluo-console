@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if not "%~1"=="" set "DSH_GATEWAY_DATA=%~f1"
if not defined DSH_GATEWAY_DATA exit /b 2
if not exist "%DSH_GATEWAY_DATA%\config\gateway.config.yaml" exit /b 2
if not defined BAOLUO_NODE set "BAOLUO_NODE=C:\Program Files\nodejs\node.exe"
if exist "%DSH_GATEWAY_DATA%\config\runtime.env" (
  "%BAOLUO_NODE%" --env-file="%DSH_GATEWAY_DATA%\config\runtime.env" dist\bin.js stop
) else (
  "%BAOLUO_NODE%" dist\bin.js stop
)
exit /b %errorlevel%
