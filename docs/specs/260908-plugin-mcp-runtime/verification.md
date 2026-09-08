# 验证记录

2026-09-08，本地 macOS arm64。这份记录区分真实 CLI 进程验证与后续部署验收，不代表 sandbox/daemon 全链路已经通过。

## 早期入口验证（文件结果通道和稳定 wire 入口之前）

- `uv run pytest tests/test_plugin_mcp_config.py tests/test_plugin_mcp_command.py -q -n 0 --run-process --timeout=30`：7 passed。包括真实启动受控 CLI，验证无 Host 环境兜底、JSON 中凭据脱敏、原 server 不能被命令选项替换、运行期路径重新校验。
- 真实固定 fork mcp2cli（含 `bb64210` 修复）连接本地 HTTP fixture：发现 8 个工具；Bearer 与 X-API-Key 使用执行环境值，普通 `X-Literal: env:...` 保持字面值；移除引用环境变量后未发出 HTTP 请求。脚本、stdout、stderr 均未出现测试凭据值。
- Mock Center 固定源码 `c70a4ef` 的 darwin-arm64 插件包，SHA-256 `38e780bd3a21fdad1eaea96c017e4477ff4a480eb785ba8b96f4b99c7a142436`：经实际入口脚本执行 `--list`、`list-datasets --stdin`（输入 `{}`）、`--read-resource ui://mock-center/catalog.html` 均成功；输出分别约 12.6KB、6.2KB、535KB，资源保持完整 HTML/UI 元数据。
- 整包实测先发现 fixture command 使用了规范禁止的占位符，改为 `./...` 后加载通过；又发现 mcp2cli 无参数工具不接受 `--stdin`，fork 已补统一 MCP JSON 入口并重跑成功。未把前两次失败写成通过。

## 当前服务通道验证

- 当前 wrapper 回归：`uv run pytest -q tests/test_plugin_mcp_command.py -m process` 为 7 passed。受控 CLI 连续写入 stdout 超过 4 MiB 或 stderr 超过 128 KiB 时，wrapper 返回固定错误，并确认同一进程组内的派生子进程已经退出；这证明读取在 pipe 源端有界，而非 `communicate()` 之后截断。
- 固定制品回归：`uv run --with docker/sandbox-images/default/mcp2cli/mcp2cli-3.7.0+blade.2-py3-none-any.whl --with mcp==2.1.1 pytest -q tests/test_plugin_mcp_io.py tests/test_plugin_mcp_command.py -m process --run-process` 为 9 passed、3 deselected。包含真实固定客户端、SDK 2.1.1、LocalExecutionRuntime 的大资源与稳定 wire 调用。
- 组合基线回归：MCP 配置、服务、选择、资源与 Engine 相关用例为 157 passed；激活顺序覆盖「数据库选择 → 权威 HOME → 安装/activated 通知 → MCP 准备 → valid 状态」。daemon 发布单测为 1 passed，使用受控 daemon RPC 与真实平台发布脚本验证 create-only 语义；这不是远端 daemon 主机端到端验收。
- 固定客户端双运行时回归：受控 `DaemonSandboxProvider` 和 sandbox provider 都由真实 `mcp2cli-3.7.0+blade.2` 执行 list/help/call；daemon 同时覆盖 stdio，二者均覆盖会话环境 Bearer/X-API-Key、普通 `env:` header 字面值、结果脱敏，以及缺少 Key 时零 HTTP 请求。该测试模拟 daemon RPC 传输，不替代真实远端 daemon 的部署验收。
- PLUGIN_DATA 固定在 `<runtime>/plugin-data/<plugin>`；受控回归覆盖其父目录指向 runtime 外部或 plugins 目录、以及专属目录指向其他插件数据目录的符号链接，均被入口拒绝。
- 受控 CLI 经真实 LocalExecutionRuntime（默认 stdout 100 KiB）读取 535 KiB 资源成功，私有输入/结果文件均已清理。
- 500 条目 daemon 包通过私有发布脚本完成，不把 descriptor 放进 argv；第 501 条目明确拒绝。
- 配置/执行/服务/有界 IO focused 回归 24 passed（含受控进程），Go TestReadFile 回归通过。
- 相关既有执行、Docker/daemon 文件与文档读取回归：116 passed、9 skipped。
- Windows 命令构造已有单元验证，UTF-8 文件输入在 POSIX 真实进程测试通过；尚无真实 Windows 宿主端到端证据。

待最终当前提交补充：联合单元/进程测试、本地 Codex review、CI 与线上终审、sandbox/daemon 环境以及离线镜像实测。
