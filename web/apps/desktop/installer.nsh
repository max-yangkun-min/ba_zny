; Blade 安全卸载钩子。
; 只向 Blade 自己发送退出请求，绝不使用 taskkill /IM Blade.exe：
; daemon 的镜像名也可能是 blade.exe，按名称杀进程会误伤用户独立 daemon。
!macro customUnInstall
  MessageBox MB_OK|MB_ICONINFORMATION "Blade 客户端将移除程序文件，但不会删除用户设置、工作文件或独立 daemon。浏览器中已加载的 Blade 扩展不会自动移除，请卸载后在 chrome://extensions 或 edge://extensions 中手动移除。"
  IfFileExists "$INSTDIR\Blade.exe" 0 blade_uninstall_done
    ExecWait '"$INSTDIR\Blade.exe" --prepare-uninstall' $0
    ; 主进程会等待托管 daemon 完成 shutdown（最长约 3 秒）。给文件句柄
    ; 留出回收时间；超时也只让 NSIS 按正常锁文件策略处理，不强杀进程。
    Sleep 5000
  blade_uninstall_done:
!macroend
