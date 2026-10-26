!include "${__FILEDIR__}\..\..\..\scripts\client-distribution\installer-finish.nsh"

!macro customUnInstall
  ${IfNot} ${isUpdated}
  MessageBox MB_OK|MB_ICONINFORMATION "Blade 客户端将移除程序文件，但不会删除用户设置、工作文件或独立 daemon。浏览器中已加载的 Blade 扩展不会自动移除，请卸载后在 chrome://extensions 或 edge://extensions 中手动移除。" /SD IDOK
  ${EndIf}
  IfFileExists "$INSTDIR\Blade.exe" 0 blade_uninstall_done
    ExecWait '"$INSTDIR\Blade.exe" --prepare-uninstall' $0
    Sleep 5000
  blade_uninstall_done:
!macroend
