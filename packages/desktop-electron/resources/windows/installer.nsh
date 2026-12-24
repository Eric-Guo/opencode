!macro customInstall
  IfFileExists "$INSTDIR\SigmaAgents Lite.cmd" 0 +2
    CreateShortCut "$SMPROGRAMS\SigmaAgents Lite.lnk" "$INSTDIR\SigmaAgents Lite.cmd" "" "$INSTDIR\SigmaAgents.exe" 0 SW_SHOWMINIMIZED
  ; Chromium's sandbox needs read/execute access to the installed runtime files.
  ; https://github.com/electron/electron/issues/49143#issuecomment-3618354787
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR" /grant "*S-1-15-2-2:(OI)(CI)(RX)"'
  Pop $0
!macroend

!macro customUnInstall
  IfFileExists "$INSTDIR\SigmaAgents Lite.cmd" 0 +2
    Delete "$SMPROGRAMS\SigmaAgents Lite.lnk"
!macroend
