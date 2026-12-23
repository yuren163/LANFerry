@echo off
setlocal
title LANFerry
chcp 65001 >nul
pushd "%~dp0" || goto :failed
set "nodeExe=%CD%\runtime\node.exe"
if not exist "%nodeExe%" (
    where node.exe >nul 2>&1
    if errorlevel 1 (
        echo Node.js runtime not found. Extract the whole portable package before starting.
        popd
        goto :failed
    )
    set "nodeExe=node.exe"
)
"%nodeExe%" "server.js" --prompt-port
set "result=%errorlevel%"
popd
if "%result%"=="0" exit /b 0
:failed
pause
exit /b 1
