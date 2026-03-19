# 技术设计

## 架构概览

所有修改集中在 `pi-prototype/src/plan-mode.ts` 一个文件中，涉及三个机制的修复：

```mermaid
sequenceDiagram
    participant User
    participant AgentLoop as Agent Loop (pi-mono)
    participant PlanMode as Plan Mode Extension
    participant LLM

    Note over AgentLoop: 轮开始
    AgentLoop->>PlanMode: before_agent_start
    PlanMode->>AgentLoop: setActiveTools(planning/executing)
    AgentLoop->>PlanMode: context event
    PlanMode->>PlanMode: 过滤旧阶段消息 + 注入当前阶段指令
    AgentLoop->>LLM: API call (带阶段指令)

    Note over LLM: 规划阶段：write_plan → confirm_plan
    LLM->>AgentLoop: confirm_plan tool call
    AgentLoop->>PlanMode: confirm_plan.execute()
    PlanMode->>PlanMode: setExecutingPhase()
    PlanMode->>AgentLoop: sendMessage("steer"): 引导停止
    PlanMode->>PlanMode: pendingExecutionStart = true
    PlanMode-->>AgentLoop: tool result: "已确认"

    Note over AgentLoop: steer 消息注入
    AgentLoop->>LLM: API call (模型看到 steer 消息)
    LLM-->>AgentLoop: 文本回复（结束轮次）

    Note over AgentLoop: 无 followUp → runLoop 退出 → agent_end
    AgentLoop->>PlanMode: agent_end 事件
    PlanMode->>AgentLoop: sendUserMessage(执行开始消息)

    Note over AgentLoop: 全新 prompt 循环
    AgentLoop->>PlanMode: before_agent_start (executing)
    PlanMode->>AgentLoop: setActiveTools(executingToolNames)
    AgentLoop->>PlanMode: context event
    PlanMode->>PlanMode: 注入执行指令 + 已下载技能列表
    AgentLoop->>LLM: API call (全新 context，执行工具集 + 完整指令)
```

## 修改清单

只修改一个文件：`pi-prototype/src/plan-mode.ts`

## 详细设计

### 修改 1：context hook 注入阶段指令（需求 1）

**现状**：context hook 过滤掉所有 `PLAN_PHASE_MESSAGE_TYPES` 消息，导致 `before_agent_start` 注入的阶段指令永远无法到达 LLM。

**方案**：在 context hook 中，过滤旧消息后，将当前阶段指令作为 `<system-reminder>` 追加到第一条 user message 的内容中。

```typescript
pi.on("context", async (event) => {
  // 1. 过滤旧的阶段消息和计划快照（与现在相同）
  const filtered = event.messages.filter(...)

  // 2. 构建当前阶段的 system-reminder
  const reminder = buildPhaseReminder(phase, downloadedSkillIds)

  // 3. 追加到第一条 user message
  const firstUserIdx = filtered.findIndex(m => m.role === "user")
  if (firstUserIdx !== -1) {
    filtered[firstUserIdx] = appendReminder(filtered[firstUserIdx], reminder)
  }

  return { messages: filtered }
})
```

**`buildPhaseReminder` 输出示例（规划阶段）**：
```
<system-reminder>
你当前处于规划阶段。
只允许使用只读工具，以及 search_skills、get_skill_content。
先分析任务与技能，再使用 write_plan 工具写入计划。
规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。
调用 confirm_plan 会展示计划并让用户选择确认或修改。
如果用户要求修改，根据反馈使用 write_plan 修改后重新调用 confirm_plan。
</system-reminder>
```

**`buildPhaseReminder` 输出示例（执行阶段，有已下载技能）**：
```
<system-reminder>
你当前处于执行阶段。根据 plan.yaml 执行任务。

## 已下载技能（无需再次下载，可直接使用）
- ships/航母编队多轴反舰饱和打击
  → list_skill_tools("ships/航母编队多轴反舰饱和打击") 查看可用工具

## 执行技能工具的标准流程（必须遵循）
1. 使用 list_skill_tools(skill_id) 查看技能可用工具列表
2. 使用 get_skill_tool_detail(skill_id, tool_name) 获取工具参数 schema
3. 使用 run_skill_tool(skill_id, tool_name, args) 执行工具

**禁止**直接读取技能脚本源码来理解参数。
**禁止**用 spawn_agent 来执行单个技能工具。spawn_agent 只用于需要独立工作空间的复杂子任务。
**禁止**用 bash 直接运行技能脚本，除非 run_skill_tool 明确失败。
</system-reminder>
```

**`appendReminder` 辅助函数**：处理 user message 的两种 content 格式（string 或 ContentBlock[]），追加 reminder 文本。

### 修改 2：confirm_plan 后的轮次切换（需求 2）

**现状**：confirm_plan 内部调用 `setExecutingPhase()` → `setActiveTools()`，但 pi-mono agent loop 在 `_runLoop()` 启动时一次性捕获 `context.tools = this._state.tools`（浅拷贝引用），mid-turn 的 `setActiveTools` 替换 `_state.tools` 为新数组，但 `currentContext.tools` 仍指向旧数组。followUp 消息在同一个 `runLoop` 内执行，`currentContext.tools` 永远不会刷新，导致执行阶段工具不可用。

**根因分析**：
```
agent.ts _runLoop() → context.tools = this._state.tools (捕获引用)
  → runAgentLoop() → currentContext = { ...context } (浅拷贝)
    → runLoop() while(true) {
        confirm_plan → setActiveTools() → this._state.tools = 新数组
        // 但 currentContext.tools 仍指向旧数组！
        followUp → 仍在同一个 runLoop，工具集过期
      }
```

**方案**：不使用 followUp，改为在 `agent_end` 事件中通过 `sendUserMessage` 触发全新的 prompt 循环：

```typescript
// 1. steer 消息：引导模型结束当前轮
pi.sendMessage(
  {
    customType: "plan-confirm-steer",
    content: "计划已确认，工具集正在切换。请直接结束本轮回复，不要调用任何工具。",
    display: false,
  },
  { deliverAs: "steer" },
)
pendingExecutionStart = true

// 2. agent_end 事件：loop 结束后触发全新 prompt 循环
pi.on("agent_end", async (event) => {
  if (!pendingExecutionStart) return
  pendingExecutionStart = false
  // 用户 abort 时不自动启动执行
  const lastMsg = event.messages.at(-1)
  if (lastMsg?.role === "assistant" && lastMsg.stopReason === "aborted") return
  pi.sendUserMessage(buildExecutionStartMessage(downloadedSkillIds))
})
```

**为什么这样有效**：
1. steer 消息让模型停止当前轮，不再调用工具
2. 没有 followUp，`runLoop` 的外层 while 自然退出，`agent_end` 触发
3. `agent_end` 时 `isStreaming=false`，`sendUserMessage` 走完整的 `prompt()` → `_sendPrompt()` → `before_agent_start` 路径
4. `before_agent_start` 中 `setActiveTools(executingToolNames)` 被调用
5. 新的 `_runLoop()` 创建全新的 `context.tools`，包含正确的执行工具集

**注意**：`plan-confirm-steer` 在 context hook 的 `PLAN_TRANSIENT_MESSAGE_TYPES` 过滤列表中，这只过滤历史中残留的 custom message entry，不影响 steer 投递（steer 通过 `dequeueSteeringMessages()` 直接注入 `runLoop` 的 `pendingMessages`）。

### 修改 3：已下载技能状态追踪（需求 3）

**现状**：confirm_plan 结果只显示 `downloaded=1, skipped=0, failed=0`，不列出具体 skill_id。

**方案**：

1. 新增 extension 级状态变量 `downloadedSkillIds: string[]`
2. 在 confirm_plan 中，`downloadPlanSkills` 返回后更新此变量
3. 在 confirm_plan 结果文本中列出实际下载的 skill_id
4. `buildPhaseReminder("executing", ...)` 读取此变量生成已下载技能列表

```typescript
// extension 闭包内新增
let downloadedSkillIds: string[] = []

// confirm_plan 中
const autoDownload = await downloadPlanSkills(...)
downloadedSkillIds = [...new Set([...downloadedSkillIds, ...autoDownload.downloaded])]
```

结果文本变为：
```
用户已确认计划，已切换到执行阶段。
已下载技能：ships/航母编队多轴反舰饱和打击
请使用 list_skill_tools 查看各技能的可用工具。
```

### 修改 4：session_start 恢复已下载技能（需求 3 补充）

**场景**：session 恢复时，phase 从 entry 中恢复为 "executing"，但 `downloadedSkillIds` 为空。

**方案**：在 `session_start` 中，如果恢复为 executing phase，扫描 `skillsDir(sessionDir)` 获取已下载的技能目录，反推 skill_id 填充 `downloadedSkillIds`。

```typescript
// session_start 中
if (planStateEntry?.data?.phase === "executing") {
  phase = "executing"
  downloadedSkillIds = await scanDownloadedSkills(options.sessionDir)
}
```

## 测试策略

1. **单元测试**：测试 `buildPhaseReminder` 和 `appendReminder` 的输出格式
2. **集成测试**：验证 context hook 注入后的 messages 数组包含阶段指令
3. **端到端验证**：使用 MiniMax-2.5 实际运行规划/执行流程，检查 Helicone 日志确认指令可见。测试参考 docs/PI_PROTOTYPE_TESTING.md , 提示词：“帮我制定一个打击敌方舰队的多轴打击方案”

## 安全考虑

- `appendReminder` 中 skill_id 内容来自 Skill Registry，可信来源，无需额外转义
- steer/followUp 消息使用 `display: false`，不会在 TUI 中显示给用户
