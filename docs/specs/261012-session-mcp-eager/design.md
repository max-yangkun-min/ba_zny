# 会话 eager MCP 工具进入 runner 执行上下文

关联：#3473；Related to #3202、#3201。

## 现场与根因

preview 故障会话 `2026-1012-0654-algt4ffd` 的 `mcp-sources.json` 已保存 eager 配置，目录也包含四个工具，但 runner 只安装 `plugin_list/inspect/run` 三个固定工具。Go Store 没有读取 `exposure/eager_tools`，因此模型无法直接调用角色说明中要求的工具。

2026-10-12 只读核查 `.blade/history/session.jsonl`：`agent-instructions-solution` 已发布主角色说明，实际 message.content 长 2324 个字符，包含 `send_user_message`、`delegate_task` 和只有发布消息才对用户可见的约定。角色说明属于标准 Context，不在 `run_spec.system_prompt` 或条目引用的 `plugin_context` 中；无需另加 system prompt 或修改 Python 组装链。

## 代码设计

- Go Store 从会话私有元数据读取已发现的 MCP catalog，结合当前来源配置、凭据撤销状态、`include_tools`、`eager_tools`、`disable_tools_json` 和 agent 可见性生成模型函数定义。整个投影无外部网络请求，不新增 Python 调用或环境变量。eager 与 inspect 共用 `redactToolDefinition`，按当前来源凭据遮蔽工具说明与 schema，避免凭据进入模型请求或冻结历史。
- 内部 `session-tools` 操作复用 runner 插件服务鉴权和会话所有权校验，对公开 plugin-tools 入口不可用。不返回 URL、凭据或 MCP 内部 metadata。
- 根运行和子智能体共用同一份投影，执行模式安装完整 schema；计划模式不安装。根运行冻结后的 `run_spec.tools/tool_names` 包含相同定义，保持历史与实际模型请求一致。
- LLM 名称沿用 `mcp_<source>__<tool>_<sha256前16位>`，规范化字符后截取前47字符；runtime 名称为 `mcp_<source>:<tool>`。直接工具调用转换成来源ID、原工具名和原业务参数，复用 Go `Dispatcher.Run` 的即时授权、schema校验与 MCP 连接，不回退到 Python platform-tool 或本地执行环境。
- eager 数量上限32、完整工具定义总预算64KiB，显式 eager_tools 优先。未选中、超预算或含外部 schema 引用的工具仍通过已有 plugin_inspect/run 提供。eager 目录缺失明确报错，避免静默丢失。

## 验证与边界

本地离线集成测试 `TestSessionEagerToolsReachModelAndCallMCP` 经过真实 Store、Go HTTP handler、runner PrepareRun/GetChildSpec、LLM HTTP请求及 MCP server。主会话实际模型请求含四个 MCP 完整定义，worker 只含 send_user_message；模型返回该函数调用后真实 MCP 收到 hello。主会话四种工具均能调用，worker 调用其余三种被拒绝；额外覆盖不可信工具说明/schema携带凭据时主/子spec与实际模型请求均不泄露、冻结列表一致性、跨用户拒绝、凭据撤销、禁用工具、lazy显式eager、catalog刷新与数量/工具定义预算。LLM 与 personal-agent 为本地受控 HTTP fixture；这证明协议链路，不宣称已在 preview 发版或完成真实账号的长任务委派。

实际投影核查：只读提取现场角色与目录两个 Context，使用现有 `childRunFixture` 注入同形状 atoms，经 `Engine.Run` 捕获 `Model.Complete` 的 request.messages；确认其中同时含 `send_user_message`、`delegate_task` 和 `session:personal-assistant`。临时 `TestIssue3473ActualModelProjection` 通过（0.05s），输入和实际模型消息保存于本机 `~/artifacts/issue-3473/preview-context.json`、`model-messages.json`，探针代码保留为 `projection-probe_test.go`，不把现场私有角色正文提交仓库。这验证真实角色 Context 的 runner 投影，没有把模型遵循提示词的概率行为当作确定性保证。

`TestMCPToolNamesNeverSelectBuiltinExecution` 验证与 Bash/Read 等同名的 MCP 工具仍发往 Go MCP 服务，避免本地执行。相关 Go package 测试和 vet 作为提交前检查。

本 PR 不修改角色提示词、personal-agent 任务编排或消息展示；不新增 lazy 三件套、插件 exposure 机制或 daemon 能力；不部署或发版。#3202 的历史 Python-loop 对比、lazy 三件套及其他验收不由本 PR 整体关闭，#3201 保持关联。
