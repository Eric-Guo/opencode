@echo off
setlocal DisableDelayedExpansion
set "root=%APPDATA%\ai.opencode.desktop\managed"
set "stage=%~dp0resources\sigma-lite"
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%SystemRoot%\System32"
set "HOME=%USERPROFILE%"
if not exist "%root%\owner" if not "%~1"=="--logout" (
  if exist "%root%\legacy-closed" goto signin
  if exist "%root%\..\.thape-sso-bearer-api-key" goto signin
  if not defined THAPE_SSO_BEARER_API_KEY goto signin
  "%~dp0SigmaAgents.exe" --sigma-lite-enroll
  if errorlevel 1 goto signin
  if not exist "%root%\owner" goto signin
)
set "THAPE_SSO_BEARER_API_KEY="
if "%~1"=="--logout" (
  "%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%" --logout
) else (
  "%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%"
)
exit /b %errorlevel%

:signin
echo Open SigmaAgents and sign in first.
exit /b 78
