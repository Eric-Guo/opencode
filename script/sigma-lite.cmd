@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
set "stage=%~dp0resources\sigma-lite"
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%SystemRoot%\System32"
set "HOME=%USERPROFILE%"
set "action=--attach"
if "%~1"=="--logout" set "action=--logout"
if "%~1"=="--reset-account" set "action=--reset-account"
if not "%action%"=="--attach" goto launch
if not "%~1"=="" exit /b 78

rem Only the account host inherits the key, even on the first launch.
setlocal DisableDelayedExpansion
set "THAPE_SSO_BEARER_API_KEY="
"%stage%\node.exe" "%stage%\sigma-lite.mjs" --shortcut
endlocal & set "status=%errorlevel%"
if not "%status%"=="76" exit /b %status%
"%~dp0SigmaAgents.exe" --sigma-lite-enroll
if not "%errorlevel%"=="0" exit /b %errorlevel%

:launch
set "THAPE_SSO_BEARER_API_KEY="
"%stage%\node.exe" "%stage%\sigma-lite.mjs" %action%
exit /b %errorlevel%
