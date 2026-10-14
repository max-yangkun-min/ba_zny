# Hub Skill MCP 在 BSS 沙盒中的路径与权限

会话 `2026-1009-0405-4lplyb7h` 中，demo 用户执行 `blade hub skill use demo/minimaxh3-shi-pin-sheng-cheng-zhu-shou` 后，返回了成功结果和 `mcp2cli` 别名；随后 `mcp2cli @... --list` 失败。注册的 stdio 命令将 `${SKILL_DIR}` 展开成 BA 所见的宿主机目录 `/opt/box/files/users/5/...`，该路径在用户沙盒内不存在。模型改用 `/root/.blade/runtime/...` 后，还需要手工给 `bin/video-gen-mcp` 加执行权限。Skill 文档读取正常，视频任务最终成功提交；失败发生在 MCP 工具首次加载，不是 Hub 搜索或视频网关调用。

## 修复契约

- BA 会话运行目录在用户沙盒内统一映射到 `/root/.blade/runtime/<session_id>/...`。`SandboxServiceProvider.runtime_state_path` 向执行运行时提供这条映射，`container_skill_location` 和 MCP 注册复用它；不得把宿主机路径写进沙盒命令。
- Hub ZIP 可能没有标记 MCP 入口为可执行。使用 Skill 时，只对 `mcp.json` 指向的包内本地命令补执行位，并在同步到 BSS 前完成。绝对路径、外部命令和 HTTP MCP 不做权限修改；拒绝逃出 Skill 目录的路径。文件检查放在线程中，避免阻塞 BA 的事件循环。
- BSS 从 Hub 缓存复制到会话挂载目录时保留普通文件权限，避免已经带执行位的入口在复制中退化为 `644`。

## 验证与部署边界

BA 相关测试 88 通过、1 跳过，Ruff 通过；BSS `go test ./...` 通过。用会话中的真实 Skill 和正确的沙盒路径构造 MCP 命令，在 55 的现有用户沙盒里执行 `mcp2cli --mcp-stdio ... --list`，能列出 `list-video-sources` 与 `submit-video`。现网 BA 仍是旧镜像，旧会话中已烘焙的别名也仍包含旧路径；重新部署代码后，需要重新执行 `blade hub skill use` 才会重写该别名。本次未触发视频生成或付费调用。

会话日志还出现一次 appmirrord `global_token_rejected`，受控自愈后 browser/app-mirror 健康接口均返回 200；这是单独的告警，与 MCP 路径错误无关。
