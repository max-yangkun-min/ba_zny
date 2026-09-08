# Windows daemon 插件安全发布

## 背景

插件包先由服务端逐文件上传到 daemon 会话目录。POSIX 路径通过描述符相对的 no-follow 操作发布；CPython 在 Windows 上没有对应的 `dir_fd` 能力，因此不能安全地回退到路径式 Python 脚本。

## RPC 契约

`publish_plugin` 只接受：会话根目录、暂存目录名、插件名、完成标记名，以及 slash 分隔的相对目录和文件清单。daemon 验证会话根是 `HOME/.blade/runtime/<session>` 的直接子目录，暂存名以 `.mcp-stage-` 开头，其他名称都是单一安全段。它自行派生：

- source: `<session>/.mcp-stage-*/package/<relative>`
- target: `<session>/plugins/<plugin>/<relative>`
- marker: `<session>/mcp-prepared/<marker>`

控制连接已有 daemon 身份鉴权；此 RPC 不新增路径授权或版本预检。

## Windows 实现

Windows daemon 用 `NtCreateFile` 的 `RootDirectory` 逐段打开目录，并为每个打开的句柄拒绝 reparse point 和非目录。文件源同样以父目录句柄相对打开，并拒绝 reparse point。每个目标文件写入同父目录的私有临时文件，`FlushFileBuffers` 后以 `NtSetInformationFile(FileRenameInformation)` 原子改名；改名不允许覆盖。所有文件成功后才创建普通完成标记。

已有目标文件保留，保持插件重试不覆盖用户内容的既有语义。失败不会创建完成标记，且临时文件在关闭时删除。

## 验证

通用 Go 契约测试覆盖 scope、暂存名和相对路径拒绝；Windows 以 `GOOS=windows GOARCH=amd64 go test -c ./internal/daemon` 交叉编译 native API 路径。真实 Windows runner 仍负责验证 NTFS junction/symlink 竞态和实际发布结果。
