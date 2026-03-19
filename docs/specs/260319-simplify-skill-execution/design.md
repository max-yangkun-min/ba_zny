# 技术设计

## 架构概览

```mermaid
graph LR
    Agent["智能体 (pi-mono)"]
    BT["Built-in Tools<br/>list / detail / run"]
    Runner["skill-runner.py"]
    Skill["tools.py<br/>(@tool 函数)"]

    Agent -->|"调用"| BT
    BT -->|"subprocess"| Runner
    Runner -->|"importlib 内省"| Skill
    Agent -->|"fallback: bash"| Runner
```

**核心变化**：MCP 连接层 → subprocess 调用。智能体不再通过 HTTP/MCP 协议与 Skill Registry 通信获取工具，而是直接通过 `skill-runner.py` 内省本地已下载的 `tools.py`。

## 新增组件

### 1. `skill-runner.py`

**位置**: `pi-prototype/src/skill-runner.py`

**职责**: 通用 LangChain `@tool` 内省与执行器

**CLI 接口**:

```bash
# 列出工具
python skill-runner.py <skill_path> --list
# 输出: [{"name": "acquire_situation", "description": "步骤1: 态势感知..."}, ...]

# 工具详情
python skill-runner.py <skill_path> --detail <tool_name>
# 输出: {"name": "...", "description": "...", "args_schema": {...}}

# 执行工具
python skill-runner.py <skill_path> --run <tool_name> --session-dir /path/to/session --args '{"key": "value"}'
# 输出: {"success": true, "result": {...}}
# 错误: {"success": false, "error": "..."}
```

**实现要点**:

1. **工具发现**: `importlib` 动态导入 `<skill_path>/tools.py`，遍历 `__all__` 列表，过滤出 LangChain `StructuredTool` 实例（`@tool` 装饰后的对象类型）
2. **Schema 提取**: 从 `tool.args_schema` (Pydantic model) 调用 `.schema()` 获取 JSON Schema，过滤掉 `InjectedToolArg` 标记的字段（这些由平台注入，不暴露给智能体）
3. **工具执行**: 调用 `tool.ainvoke({"session_dir": session_dir, **user_args})`，捕获异常，统一输出 JSON
4. **InjectedToolArg 过滤**: 检查参数的 `metadata` 中是否包含 `InjectedToolArg` 实例，有则从 schema 中移除该字段，执行时自动注入

**错误处理**:
- `tools.py` 不存在 → `--list` 返回 `[]`，`--run` 返回 `{"success": false, "error": "..."}`
- 工具名不存在 → 返回错误 + 可用工具列表
- 执行异常 → 捕获完整 traceback，返回 `{"success": false, "error": "..."}`

### 2. Built-in 工具三件套

替换原有的 `load_skill` 工具，在 `custom-tools.ts` 中新增：

#### `list_skill_tools`

```typescript
{
  name: "list_skill_tools",
  description: "列出已下载技能的所有可用工具",
  parameters: { skill_id: string },
  // 实现: 解析 skill_id → 本地路径，subprocess 调用 skill-runner.py --list
}
```

#### `get_skill_tool_detail`

```typescript
{
  name: "get_skill_tool_detail",
  description: "获取技能中某个工具的详细信息，包括功能描述和参数 Schema",
  parameters: { skill_id: string, tool_name: string },
  // 实现: subprocess 调用 skill-runner.py --detail
}
```

#### `run_skill_tool`

```typescript
{
  name: "run_skill_tool",
  description: "执行技能中的某个工具",
  parameters: { skill_id: string, tool_name: string, args?: object },
  // 实现: subprocess 调用 skill-runner.py --run，自动注入 --session-dir
}
```

**session_dir 注入逻辑**: `run_skill_tool` 从 `CustomToolDeps` 获取当前 agent 的 session 目录，自动传递给 `--session-dir`，智能体无需关心。

**subprocess 调用方式**: `child_process.execFile("python", ["skill-runner.py", ...])` 或 `spawn`，设置合理的超时（默认 5 分钟，与 skill 工具可能产生大量计算匹配）。

### 3. 路径解析

skill 下载后的本地路径格式为 `{sessionDir}/.blade/skills/{sanitizedSkillId}/`。

新增辅助函数 `resolveSkillPath(sessionDir, skillId)`:
```typescript
function resolveSkillPath(sessionDir: string, skillId: string): string {
  const sanitized = skillId.replace(/\//g, "____")
  return path.join(sessionDir, ".blade", "skills", sanitized)
}
```

此函数复用已有的 `skill-downloader.ts` 中的路径规则。

## 删除组件

| 文件 | 删除内容 | 理由 |
|------|---------|------|
| `mcp-client.ts` | 整个文件 | McpClientPool 不再需要 |
| `custom-tools.ts` | `load_skill` 工具、`mcpToolToDefinition()`、`namespaceToolName()`、`jsonSchemaToTypeBox()`、`sanitizeSegment()` | MCP 工具转换不再需要 |
| `agent-manager.ts` | `#preloadSkillTools()`、`createToolBridgeExtension()`、`PreloadState` 类型、`AgentRecord.registeredTools/registerTool` 字段 | 动态注册不再需要 |
| `types.ts` | `McpToolInfo` 接口、`CustomToolDeps.mcpClientPool` 字段 | MCP 类型不再需要 |
| `__tests__/mcp-tool-binding.test.ts` | 整个文件 | MCP 绑定测试 |
| `__tests__/child-agent-mcp-preload.test.ts` | 整个文件 | MCP 预加载测试 |
| `package.json` | `@modelcontextprotocol/sdk` 依赖 | 不再使用 |

## 修改组件

### `agent-manager.ts` - 子智能体创建流程简化

**Before**:
```
createChildAgent → createAgentRecord (with tool bridge extension)
  → #preloadSkillTools (async, 10s timeout, MCP listTools)
  → preloadState shared with createChildPromptExtension
  → prompt: "已预加载 N 个 MCP 工具: [...]" 或 "未预加载，可调用 load_skill"
```

**After**:
```
createChildAgent → createAgentRecord (无 tool bridge)
  → subprocess: skill-runner.py --list (同步获取工具列表)
  → prompt 直接注入工具列表 + 引导使用 list/detail/run 工具
```

`createChildPromptExtension` 修改为：

```
## 技能上下文
- 技能名称: {safeName}
- 技能 ID: {safeId}
- 该技能包含以下工具: {toolNames.join(", ")}
- 使用 list_skill_tools("{safeId}") 查看工具列表
- 使用 get_skill_tool_detail("{safeId}", "工具名") 查看参数详情
- 使用 run_skill_tool("{safeId}", "工具名", {参数}) 执行工具
- 如需获取技能的完整文档，可调用 get_skill_content("{safeId}")
```

### `types.ts` - 简化依赖接口

从 `CustomToolDeps` 中移除 `mcpClientPool`，新增 `sessionDir: string`（用于 skill 路径解析和 session_dir 注入）。

### `custom-tools.ts` - 工具集重构

- 删除 MCP 相关函数和 `load_skill`
- 新增 `list_skill_tools`、`get_skill_tool_detail`、`run_skill_tool`
- 新增 `runSkillRunner()` 辅助函数，封装 subprocess 调用逻辑

### `index.ts` - 入口简化

移除 `McpClientPool` 的初始化和 `closeAll()` 清理逻辑。

## 测试策略

1. **skill-runner.py 单元测试**: 用一个 mock skill（包含简单的 `@tool` 函数）测试 `--list`、`--detail`、`--run` 三个子命令
2. **built-in 工具集成测试**: mock subprocess 调用，验证 `list_skill_tools`、`get_skill_tool_detail`、`run_skill_tool` 的参数传递和结果解析
3. **编译验证**: `pnpm build` 通过
4. **端到端验证**: 端到端测试需要 claude code 通过 tmux 的交互式测试（docs/PI_PROTOTYPE_TESTING.md），测试 prompt 是 “帮我制定一个打击敌方舰队的多轴打击方案” ，测试目标是看看有无卡点，是否需要超出普通用户的额外引导


## 安全考虑

1. **路径穿越**: `resolveSkillPath` 中 `skillId` 的 `/` 被替换为 `____`，防止路径穿越（复用已有逻辑）
2. **命令注入**: subprocess 使用 `execFile`（不经过 shell），参数作为数组传递，不拼接命令字符串
3. **超时保护**: subprocess 设置超时（默认 5 分钟），防止工具执行无限挂起
