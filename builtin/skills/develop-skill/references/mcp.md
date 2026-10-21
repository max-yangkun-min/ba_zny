# Skill 的 MCP 清单

Skill 根目录使用小写 `mcp.json`；不要填宿主路径或随机生成的会话路径。

```json
{
  "command": "python3",
  "args": ["${SKILL_DIR}/server.py"],
  "env": {"OUTPUT_DIR": "${SESSION_DIR}"}
}
```

- `${SKILL_DIR}` 是沙盒中的 Skill 包目录；自带二进制可写 `"command": "${SKILL_DIR}/bin/server"` 或 `"command": "./bin/server"`，上传时保留执行位。
- `${SESSION_DIR}` 是当前业务 Workspace。会话移入 Folder 后就是 Group 目录，移组后再次调用自动更新；包目录不变。程序读取 OUTPUT_DIR 等清单显式设置的环境变量。
- 模板只用于 command、args 和 env 值；替换不经过 shell。`cwd` 不支持，配置会明确报错；脚本资源用 SKILL_DIR 绝对路径，输出用 SESSION_DIR。启动命令的工作目录仍由调用方决定。
- 沙盒全局目录中的内置 Skill 使用同一份清单契约，目录索引会提供 MCP 调用入口。

HTTP 服务写 `"type": "streamable-http"`、`url` 和可选 headers。仅本机允许 HTTP，其余使用 HTTPS。header 值使用 `env:MCP_TOKEN` 或 `file:/run/secrets/token`；不要内嵌凭据或目录模板。不支持 SSE。

Plugin 根目录的 MCP 清单是另一种格式：带 `$schema` 和 `mcpServers`。Plugin 的 args/env 支持 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}`、`${WORKSPACE_DIR}`；WORKSPACE_DIR 是当前业务 Workspace，PLUGIN_DATA 仍是当前会话的插件数据目录。Plugin 自带 executable 的 command 写 `./bin/server`，不要写 `${PLUGIN_ROOT}/bin/server`。Plugin cwd 仍限 PLUGIN_ROOT / PLUGIN_DATA。

本地 Skill 上传 API 的文件项：`{"path":"bin/server","content":"<base64>","encoding":"base64","executable":true}`。文本省略 encoding。CLI 的 `blade session upload-skill` 和 `blade chat --skill` 自动处理二进制与执行位。新增二进制/执行位上传仅用于沙盒会话。

## Code Mode 程序调用

需要在 TypeScript 程序里调用 Skill 的 Python 工具时，先用 lazy_tool_search 搜索 attach_skill，再按搜索结果传入 `skill_path`（沙盒内的 Skill 绝对目录）。平台读取同一份 mcp.json、启动 stdio 进程并返回真实工具的 codeName、输入/输出类型。之后可在 code_mode_run 中通过这些名称调用；完整数据留在程序，使用 text 输出摘要。普通 lazy_tool_run 也能使用绑定后的完整工具标识。

Python 依赖仍由包声明的启动入口准备，日志放 stderr，stdout 只用于 MCP；离线部署预装依赖或准备可用缓存。一次程序运行内复用进程，程序结束/停止时回收；下一次按同一包声明重新启动，不保留 Python 内存状态。示例见仓库 `docs/examples/code-mode/strategy/`。
