!macro customInstall
  IfFileExists "$INSTDIR\SigmaAgents Lite.cmd" 0 +2
    CreateShortCut "$SMPROGRAMS\SigmaAgents Lite.lnk" "$INSTDIR\SigmaAgents Lite.cmd" "" "$INSTDIR\SigmaAgents.exe" 0 SW_SHOWMINIMIZED
  ; Leave a separately installed Ghostty.lnk alone. Start shells in the user's home.
  ${If} ${FileExists} "$INSTDIR\resources\ghostty\bin\ghostty.exe"
    CreateDirectory "$SMPROGRAMS\SigmaAgents"
    Push $0
    StrCpy $0 "$OUTDIR"
    SetOutPath "$PROFILE"
    CreateShortCut "$SMPROGRAMS\SigmaAgents\Ghostty.lnk" "$INSTDIR\resources\ghostty\bin\ghostty.exe"
    SetOutPath "$0"
    Pop $0
  ${EndIf}
  ; Chromium's sandbox needs read/execute access to the installed runtime files.
  ; https://github.com/electron/electron/issues/49143#issuecomment-3618354787
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR" /grant "*S-1-15-2-2:(OI)(CI)(RX)"'
  Pop $0
!macroend

!macro customUnInstall
  IfFileExists "$INSTDIR\SigmaAgents Lite.cmd" 0 +2
    Delete "$SMPROGRAMS\SigmaAgents Lite.lnk"
  ${If} ${FileExists} "$INSTDIR\resources\ghostty\bin\ghostty.exe"
    Delete "$SMPROGRAMS\SigmaAgents\Ghostty.lnk"
    RMDir "$SMPROGRAMS\SigmaAgents"
  ${EndIf}
!macroend
