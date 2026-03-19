# 需求文档

## 简介

修复 pi-prototype 子智能体两个关联 bug：MCP 工具全程不可用（#154）和 system prompt 结构不符合设计（#155）。

## 需求

### 需求 1 - 子智能体 MCP 工具自动预注册（#154）

**用户故事：** 作为根智能体，我想要 spawn 的子智能体在启动时就拥有对应技能的 MCP 工具，以便子智能体不需要手动调用 `load_skill` 即可使用 MCP 能力。

#### 验收标准

1. 当 `spawn_agent` 创建子智能体时，如果技能 `hasMcpTools=true`，那么系统应该自动调用 `mcpClientPool.listTools()` 并注册到子智能体的工具列表中
2. 当 MCP 工具预注册失败时（如网络不可用），系统应该记录警告但不阻止子智能体启动
3. 子智能体的 LLM 请求 tools 列表中应包含 MCP 工具（如 `default____get_battlefield_overview`）

### 需求 2 - 子智能体 system prompt 结构修正（#155）

**用户故事：** 作为子智能体，我想要 developer message 只包含基础规则（角色定义 + 文件协作规范），以便有效上下文不被 AGENTS.md 和多余信息挤占。

#### 验收标准

1. 子智能体的 developer message 不应包含 `# Project Context` 部分（即不注入 AGENTS.md）
2. 技能上下文（技能名称、ID、MCP 工具列表）通过 extension 注入到 systemPrompt 末尾
3. `formatChildUserMessage` 只返回纯任务文本，不包含 `<system-reminder>` 标签
