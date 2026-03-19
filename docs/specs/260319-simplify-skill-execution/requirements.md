# 需求文档

## 简介

移除 pi-prototype 中所有 MCP 相关代码（McpClientPool、动态工具注册、preload 流程），改用平台侧通用 skill-runner.py 内省 LangChain `@tool` 函数，通过 built-in 工具（list / detail / run）让智能体直接执行 skill 工具。

## 需求

### 需求 1 - 平台侧 Skill Runner

**用户故事：** 作为平台开发者，我想要一个通用的 Python 脚本，能自动发现并执行任意 skill 中的 LangChain `@tool` 函数，以便智能体无需 MCP 连接即可使用 skill 工具。

#### 验收标准

1. `skill-runner.py` 位于 `pi-prototype/src/` 目录下，随项目分发
2. 当执行 `python skill-runner.py <skill_path> --list` 时，系统应该输出该 skill 中所有 `@tool` 装饰器函数的 JSON 列表，包含 name、description 字段
3. 当执行 `python skill-runner.py <skill_path> --detail <tool_name>` 时，系统应该输出该工具的完整信息，包含 name、description、参数 JSON Schema（从 LangChain tool 的 args_schema 提取）
4. 当执行 `python skill-runner.py <skill_path> --run <tool_name> --session-dir <dir> --args '<json>'` 时，系统应该执行对应工具函数，自动注入 `session_dir` 参数（通过 InjectedToolArg 机制），并将结果以 JSON 输出到 stdout
5. 如果 skill 目录下不存在 `tools.py`，`--list` 应返回空数组，`--run` 应返回错误信息

### 需求 2 - Built-in 工具三件套

**用户故事：** 作为智能体，我想要通过 built-in 工具查看和执行 skill 工具，以便我不需要理解 skill 的内部实现细节。

#### 验收标准

1. 提供 `list_skill_tools(skill_id)` 工具，调用 skill-runner.py --list，返回该 skill 的工具列表（name + description）
2. 提供 `get_skill_tool_detail(skill_id, tool_name)` 工具，调用 skill-runner.py --detail，返回工具的完整描述和参数 schema
3. 提供 `run_skill_tool(skill_id, tool_name, args)` 工具，调用 skill-runner.py --run，自动注入 session_dir（使用当前 agent 的 session 目录），返回执行结果
4. 智能体仍可通过 bash 直接调用 skill-runner.py 作为 fallback

### 需求 3 - 移除 MCP 支持

**用户故事：** 作为平台开发者，我想要彻底移除 MCP 相关代码，以便降低系统复杂度和维护成本。

#### 验收标准

1. 删除 `mcp-client.ts`（McpClientPool）
2. 删除 `custom-tools.ts` 中的 `load_skill` 工具定义
3. 删除 `custom-tools.ts` 中的 `mcpToolToDefinition`、`namespaceToolName`、`jsonSchemaToTypeBox` 等 MCP 辅助函数
4. 删除 `agent-manager.ts` 中的 `#preloadSkillTools`、`createToolBridgeExtension`、动态工具注册逻辑
5. 删除 `AgentRecord` 中的 `registeredTools`、`registerTool`、`loadedSkillIds`、`loadedToolNames` 等 MCP 相关字段
6. 删除 MCP 相关测试文件（`mcp-tool-binding.test.ts`、`child-agent-mcp-preload.test.ts`）
7. 移除 `@modelcontextprotocol/sdk` 依赖
8. 项目仍能正常编译（`pnpm build`）

### 需求 4 - 子智能体 Prompt 适配

**用户故事：** 作为子智能体，当我被 spawn 时，我应该知道有哪些工具可用以及如何使用它们，以便快速开始任务。

#### 验收标准

1. 当 `spawn_agent` 创建子智能体时，如果 skill 已下载，prompt 中应注入该 skill 的工具列表（通过 skill-runner.py --list 获取）
2. Prompt 中应告知子智能体使用 `list_skill_tools`、`get_skill_tool_detail`、`run_skill_tool` 工具来操作 skill
3. 不再有任何 MCP 预加载或动态注册流程
