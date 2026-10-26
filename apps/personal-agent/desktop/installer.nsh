!include "${__FILEDIR__}\..\..\..\scripts\client-distribution\installer-finish.nsh"

!macro customUnInstall
  ; NSIS also runs this hook while replacing an older installation.
  ${IfNot} ${isUpdated}
  IfFileExists "$INSTDIR\PersonalAgent.exe" 0 pa_uninstall_done
    ExecWait '"$INSTDIR\PersonalAgent.exe" --prepare-uninstall' $0
    Sleep 5000
  pa_uninstall_done:
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.bladeai.personal-agent"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.bladeai.personal-agent"
  ${EndIf}
!macroend
