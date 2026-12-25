@echo off
setlocal DisableDelayedExpansion
set "root=%APPDATA%\ai.opencode.desktop\managed"
set "stage=%~dp0resources\sigma-lite"
if not exist "%root%\owner" if not "%~1"=="--logout" (
  echo Open SigmaAgents and sign in first.
  exit /b 78
)
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%SystemRoot%\System32"
set "HOME=%USERPROFILE%"
if "%~1"=="--logout" (
  "%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%" --logout
) else (
  "%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%"
)
exit /b %errorlevel%
