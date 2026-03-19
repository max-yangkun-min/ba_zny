# 需求文档

## 简介

修复 pi-prototype 中 MCP 工具绑定失效的问题。当前技能（skill）加载后，其关联的 MCP 工具虽然通过 `McpClientPool.listTools()` 成功获取，但从未被注册到 pi-coding-agent 的工具注册表中，导致 LLM 完全看不到这些工具，无法调用。

## 需求

### 需求 1 - MCP 工具动态注册

**用户故事：** 作为智能体系统，我想要在运行时通过 `load_skill` 加载技能的 MCP 工具后，这些工具能立即出现在 LLM 的可用工具列表中，以便 LLM 能够调用这些工具完成任务。

#### 验收标准

1. 当子智能体通过 `load_skill` 加载一个包含 MCP 工具的技能时，系统应该将该技能的 MCP 工具注册到 pi-coding-agent 的 `_toolRegistry` 中
2. 当 MCP 工具注册成功后，后续 LLM 请求的 `tools` 参数中应该包含这些新注册的工具定义
3. 当 LLM 调用一个已注册的 MCP 工具时，系统应该通过 `McpClientPool.callTool()` 执行该工具并返回结果
4. 当同一技能被多次加载时，系统不应该重复注册已有工具
5. 当一个技能没有 MCP 工具（`hasMcpTools: false`）时，系统不应该尝试注册任何 MCP 工具
