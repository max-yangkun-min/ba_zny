# 技术设计

## 问题分析

### 根因

`AgentSession` 没有公开的 `registerTool()` 方法。当前代码通过可选链 `(session as any).registerTool?.(tool)` 调用，实际什么都没做。MCP 工具存储在 `agent.registeredTools` 本地 Map 中但从未进入 session 的 `_toolRegistry`，LLM 的 `tools` 参数中从不包含 MCP 工具。

### 正确路径

pi-coding-agent 的 **Extension API** 提供了 `pi.registerTool(tool)` 方法（`ExtensionAPI` 接口 line 698）。调用后会：
1. 写入 extension 的 `tools` Map
2. 触发 `runtime.refreshTools()` → 重建 `_toolRegistry`
3. 下一次 LLM 请求自动包含新工具

## 架构设计

### 核心思路

创建一个 "工具桥接" ExtensionFactory，在初始化时捕获 `pi.registerTool` 回调，暴露给 `AgentManager`，使 `load_skill` 能通过此回调注册 MCP 工具。

```mermaid
sequenceDiagram
    participant LLM
    participant AgentLoop as Agent Loop
    participant LoadSkill as load_skill tool
    participant AM as AgentManager
    participant Bridge as ToolBridgeExtension
    participant ExtAPI as pi.registerTool()
    participant Registry as _toolRegistry

    LLM->>AgentLoop: tool_call: load_skill(skill_id)
    AgentLoop->>LoadSkill: execute()
    LoadSkill->>AM: registerLoadedSkillTools(agentId, tools)
    AM->>Bridge: registerTool(tool) via captured callback
    Bridge->>ExtAPI: pi.registerTool(tool)
    ExtAPI->>Registry: extension.tools.set() + refreshTools()
    Registry-->>LLM: 下一次请求包含新工具
```

## 需要修改的文件

| 文件 | 变更 |
|------|------|
| `pi-prototype/src/agent-manager.ts` | 1. 新增 `createToolBridgeExtension()` 函数<br>2. `AgentRecord` 添加 `registerTool` 回调字段<br>3. `#createAgentRecord()` 中注册 bridge extension<br>4. `registerLoadedSkillTools()` 改用 `registerTool` 回调 |
| `pi-prototype/src/custom-tools.ts` | `namespaceToolName()` 分隔符从 `__` 改为 `____`，避免与 `sanitizeSegment` 产生的 `_` 混淆 |

## 详细设计

### 1. `createToolBridgeExtension()`

```typescript
type DynamicToolRegistrar = (tool: ToolDefinition) => void

function createToolBridgeExtension(
  onReady: (registrar: DynamicToolRegistrar) => void,
): ExtensionFactory {
  return (pi) => {
    onReady((tool) => pi.registerTool(tool))
  }
}
```

Extension 初始化时立即调用 `onReady`，将 `pi.registerTool` 包装后暴露出去。

### 2. `AgentRecord` 新增字段

```typescript
interface AgentRecord extends AgentInfo {
  // ...existing fields...
  registerTool?: DynamicToolRegistrar  // 新增
}
```

### 3. `#createAgentRecord()` 改动

在创建 session extensions 时加入 bridge。由于 `record` 在 `createAgentSession()` 之后才创建（line 504），而 extension factory 在 `createAgentSession()` 内部执行，需要用中间变量捕获 registrar：

```typescript
// 在 createAgentSession() 之前
let capturedRegistrar: DynamicToolRegistrar | undefined
const toolBridgeExtension = createToolBridgeExtension((registrar) => {
  capturedRegistrar = registrar
})
sessionExtensions.push(toolBridgeExtension)

// ... createAgentSession() ...

// 在 record 创建后赋值
const record: AgentRecord = {
  // ...existing fields...
  registerTool: capturedRegistrar,
}
```

### 4. `registerLoadedSkillTools()` 改动

删除对不存在的 `session.registerTool` / `session.setActiveTools` 的调用，改为：

```typescript
async registerLoadedSkillTools(agentId, skillId, tools): Promise<string[]> {
  const agent = this.#agents.get(agentId)
  if (!agent) throw new Error(...)
  if (!agent.registerTool) throw new Error("工具桥接未就绪")

  const toolDefinitions = tools.filter(isToolDefinition)
  for (const tool of toolDefinitions) {
    if (agent.registeredTools.has(tool.name)) continue
    agent.registeredTools.set(tool.name, tool)
    agent.registerTool(tool)  // 通过 Extension API 注册
  }

  // 更新 skill/tool 追踪信息
  if (!agent.loadedSkillIds.includes(skillId)) {
    agent.loadedSkillIds.push(skillId)
  }
  agent.loadedToolNames = [...agent.registeredTools.keys()].filter(
    (name) => !agent.baseToolNames.includes(name),
  )

  return agent.session.getActiveToolNames()
}
```

注意：不再需要手动调用 `setActiveToolsByName()`，因为 `pi.registerTool()` 内部的 `refreshTools()` 会自动将新工具加入 active tools。

## 测试策略

1. **构建验证**：`pnpm build` 通过
2. **E2E 手动验证**：运行带 MCP 工具的技能，确认 LLM 请求中包含 MCP 工具定义，且工具可被调用

## 风险与注意事项

1. **Extension 初始化时序**：`createAgentSession()` 内部执行 extension factories，`onReady` 回调在 session 创建期间触发，此时 `record` 尚不存在。通过中间变量 `capturedRegistrar` 捕获回调，在 `record` 创建时赋值
2. **`custom-tools.ts` 改动最小**：`load_skill` 的调用路径不变，仍然走 `agentManager.registerLoadedSkillTools()`；唯一改动是 `namespaceToolName()` 分隔符从 `__` 改为 `____`
