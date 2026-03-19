# 技术设计

## 架构概览

两个修复都集中在 `pi-prototype/src/` 目录，主要涉及 `agent-manager.ts`、`custom-tools.ts`、`prompts.ts` 三个文件。

## 修改方案

### 1. MCP 工具自动预注册（#154）

**核心思路**：在 `createChildAgent` 中，`#createAgentRecord` 之后、`#runAgent` 之前，自动预加载技能的 MCP 工具。

**具体变更**：

- `custom-tools.ts`：导出 `mcpToolToDefinition`、`namespaceToolName` 函数
- `agent-manager.ts`：
  - 新增 `#preloadSkillTools(agent, skill, abortSignal)` 私有方法
  - 无论 `hasMcpTools` 标记如何，始终尝试 `mcpClientPool.listTools(skill.dirName)` 探测 MCP 工具
  - 用 `mcpToolToDefinition` 包装为 `ToolDefinition`，再调用 `registerLoadedSkillTools` 注册
  - 失败时：`hasMcpTools=true` 记录 `console.warn`，`hasMcpTools=false` 静默跳过
  - 10 秒超时防止慢/挂起的 MCP 端点阻塞子智能体启动
  - 新增 `PreloadState` 接口，通过共享状态将预加载结果传递给 extension

```mermaid
sequenceDiagram
    participant Root as 根智能体
    participant AM as AgentManager
    participant MCP as McpClientPool
    participant Child as 子智能体

    Root->>AM: spawn_agent(skillId, task)
    AM->>AM: createChildAgent()
    AM->>AM: #createAgentRecord(extensions=[createChildPromptExtension(preloadState)])
    AM->>MCP: listTools(skill.dirName)
    MCP-->>AM: McpToolInfo[]
    AM->>AM: registerLoadedSkillTools(agentId, skillId, wrappedTools)
    AM->>AM: preloadState.toolNames = toolNames
    AM->>Child: #runAgent(agent, userMessage)
    Note right of Child: before_agent_start 触发时，<br/>preloadState 已包含工具列表，<br/>extension 据此注入提示
```

### 2. system prompt 清理 + 技能上下文注入（#155）

**核心思路**：通过一个统一的 `createChildPromptExtension` extension，在 `before_agent_start` hook 中同时完成 prompt 清理和技能上下文注入。

**方案**：

- `createChildPromptExtension(skillName, skillId, preloadState)` extension：
  - 在 `before_agent_start` 事件中：
    1. 调用 `stripProjectContext()` 从 systemPrompt 中移除 `# Project Context` 及后续内容（保留 `Current date:` 元数据）
    2. 根据 `preloadState.toolNames` 构建技能上下文，追加到 systemPrompt 末尾
  - 返回修改后的 `{ systemPrompt }`
- `stripProjectContext()` 使用 `indexOf` 字符串查找（非正则），精确匹配 `\n# Project Context\n` 标记
- `sanitizePromptValue()` 转义 skillName/skillId 中的 markdown 标题标记、XML 标签和控制字符，防止 prompt injection
- `formatChildUserMessage` 简化为只返回纯任务文本

## 测试策略

- 单元测试（19 个）：
  - MCP 工具预注册：成功注册、hasMcpTools=false 兜底探测、端点不可用静默降级、空工具跳过、注册失败降级
  - stripProjectContext：保留 Current date 尾部、无 Project Context 不影响、末尾无 Current date、保留前置内容、AGENTS.md 多级标题
  - 技能上下文注入：预加载成功列出工具名、失败提示手动加载、markdown 标题转义、XML 标签转义、合法 # 保留、控制字符转义
  - formatChildUserMessage：只返回任务文本
- 集成测试：通过 TUI 交互式测试验证完整流程

## 安全考虑

- MCP 工具预注册失败不应阻塞子智能体启动（降级为手动 load_skill）
- `stripProjectContext` 使用精确字符串匹配 `\n# Project Context\n`，避免误删其他内容
- `sanitizePromptValue` 防止通过 skillName/skillId 注入恶意 markdown 标题或 XML 标签
