@echo off
setlocal DisableDelayedExpansion
set "desktop=%APPDATA%\ai.opencode.desktop"
if exist "%desktop%\accounts\" set "desktop=%desktop%\accounts\active"
set "root=%desktop%\managed"
set "stage=%~dp0resources\sigma-lite"
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%SystemRoot%\System32"
set "HOME=%USERPROFILE%"
if "%~1"=="--reset-account" goto resetAccount
if "%~1"=="--logout" goto logout
if exist "%root%\owner" goto launch

if exist "%root%\legacy-closed" goto signin
if exist "%root%\..\.thape-sso-bearer-api-key" goto signin
if not defined THAPE_SSO_BEARER_API_KEY goto signin
"%~dp0SigmaAgents.exe" --sigma-lite-enroll
if errorlevel 1 goto signin
if not exist "%root%\owner" goto signin

:launch
set "THAPE_SSO_BEARER_API_KEY="
"%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%"
exit /b %errorlevel%

:resetAccount
set "THAPE_SSO_BEARER_API_KEY="
"%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%" --reset-account
exit /b %errorlevel%

:logout
set "THAPE_SSO_BEARER_API_KEY="
"%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%" --logout
exit /b %errorlevel%

:signin
echo Open SigmaAgents and sign in first.
exit /b 78
