# MCP 目录与 Skill 分发

本期修复 #2940、#2946；用户另已明确授权二进制上传、Plugin 获取业务 Workspace、全局 Skill MCP 入口。

1. Skill 位于会话 runtime 树、Workspace 位于项目或 Folder 时，命令、参数和返回 SKILL.md 路径必须使用运行环境路径。
2. 已加载的 MCP 在未分组→Folder A→Folder B→移出后再次启动，必须使用当前 Workspace，无需重装或重新 bake。Skill/Plugin 包与数据仍按会话隔离；不搬迁业务文件，不重启已有后台进程。
3. 本地、Hub use/update、发布校验采用同一清单校验。未知字段、transport、目录变量明确拒绝，不静默忽略。
4. ZIP 与本地 Skill 上传保留二进制内容和执行位。文本上传保留默认 UTF-8；错误编码不能覆盖既有 Skill。
5. Plugin stdio 可通过 `${WORKSPACE_DIR}` 参数或环境值访问当前业务 Workspace，PLUGIN_ROOT/DATA 语义不变。
6. 既有全局 Skill 目录条目带 mcp.json 时提供 MCP 入口；不因宿主和容器路径不同而遗漏。
7. 不扩展 daemon MCP 能力、不改变 HTTP transport 支持范围、不迁移历史 baked 配置；SDK 代次的独立需求 #2632 和第三方 stderr 收尾问题不在这次目录修复中。
