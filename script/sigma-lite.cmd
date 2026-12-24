@echo off
setlocal
set "root=%USERPROFILE%\.sigmaagents-qa"
set "stage=%~dp0resources\sigma-lite"
if not exist "%root%\desktop\" (
  echo Open SigmaAgents QA and sign in first.
  exit /b 78
)
set "NODE_OPTIONS="
set "NODE_PATH="
set "PATH=%SystemRoot%\System32"
set "HOME=%root%"
set "USERPROFILE=%root%"
set "APPDATA=%root%\config"
set "LOCALAPPDATA=%root%\data"
set "TEMP=%root%\cache"
set "TMP=%TEMP%"
"%stage%\node.exe" "%stage%\sigma-lite.mjs" "%root%" "%~1"
exit /b %errorlevel%
