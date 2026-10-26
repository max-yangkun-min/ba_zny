; Shell startup can wait on Explorer or first-run scanning. Do not keep the
; completed wizard visible on the blocked NSIS UI thread while it runs.
!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function BladeStartApp
      HideWindow
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${Else}
        StrCpy $1 ""
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" "$1"
    FunctionEnd
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "BladeStartApp"
  !endif
  !insertmacro MUI_PAGE_FINISH
!macroend
