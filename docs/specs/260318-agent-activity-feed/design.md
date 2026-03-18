# 技术设计文档

## 架构概览

通过在 AgentManager 中添加活动事件回调机制，将子智能体的关键事件（spawn/tool call/tool result/完成/失败）从子 session 转发到根 session，根 session 的扩展通过 `setWidget` 维护一个实时更新的活动流面板。

```mermaid
sequenceDiagram
    participant Child as 子智能体 Session
    participant Ext as ActivityCapture Extension
    participant AM as AgentManager
    participant Root as ActivityFeed Extension (Root)
    participant TUI as TUI Widget / notify / sendMessage

    Child->>Ext: tool_call / tool_execution_end event
    Ext->>AM: emitActivity({type, agentId, ...})
    AM->>Root: activityHandler callback (try-catch 隔离)
    Root->>Root: 更新 ring buffer + activeChildCount
    Root->>TUI: setWidget("agent-activity", lines)
    Note over Root,TUI: agent:end 时额外触发<br/>ctx.ui.notify (即时 toast)<br/>+ sendMessage (延迟到 root 空闲)
```

## 修改的文件清单

| 文件 | 修改类型 | 说明 |
|------|---------|------|
| `pi-prototype/src/agent-manager.ts` | 修改 | 活动事件类型定义、回调机制、`#runAgent` 发射 start/end、子智能体活动捕获扩展、截断工具函数 |
| `pi-prototype/src/activity-feed.ts` | 新建 | 活动流 widget 扩展 + 三层通知机制（widget / toast / 对话消息） |
| `pi-prototype/src/index.ts` | 修改 | 注册 `createActivityFeedExtension` 到根 session |
| `pi-prototype/src/pi-shim.ts` | 修改 | 添加 `ToolCallEvent` 类型导出 |
| `pi-prototype/tsconfig.json` | 修改 | include 添加 `src/**/*.d.ts` |

## 详细设计

### 1. 活动事件类型定义（agent-manager.ts）

```typescript
export type ActivityEventType = "agent:start" | "agent:tool_call" | "agent:tool_result" | "agent:end"

export interface ActivityEvent {
  type: ActivityEventType
  agentId: string
  timestamp: number
  task?: string
  toolCallId?: string
  toolName?: string
  toolArgs?: string
  resultSummary?: string
  isError?: boolean
  status?: "completed" | "failed" | "aborted"
  error?: string
}

export type ActivityHandler = (event: ActivityEvent) => void
```

### 2. AgentManager 活动事件机制（agent-manager.ts）

```typescript
#activityHandlers = new Set<ActivityHandler>()

onActivity(handler: ActivityHandler): () => void {
  this.#activityHandlers.add(handler)
  return () => { this.#activityHandlers.delete(handler) }
}

emitActivity(event: ActivityEvent): void {
  for (const handler of this.#activityHandlers) {
    try {
      handler(event)
    } catch (error) {
      console.error("[activity-feed] handler error:", error)
    }
  }
}
```

`emitActivity` 用 try-catch 隔离每个 handler，任何 widget handler 抛错不会回灌到子 agent 扩展事件链。

### 3. 子智能体活动捕获扩展（agent-manager.ts）

在 `#createAgentRecord()` 中为子智能体添加此扩展：

```typescript
function createActivityCaptureExtension(agentId: string, manager: AgentManager): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event: ToolCallEvent) => {
      manager.emitActivity({
        type: "agent:tool_call",
        agentId,
        timestamp: Date.now(),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        toolArgs: truncateArgs(event.input, 100),
      })
    })

    pi.on("tool_execution_end", async (event: ToolExecutionEndEvent) => {
      manager.emitActivity({
        type: "agent:tool_result",
        agentId,
        timestamp: Date.now(),
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        resultSummary: truncateResult(event.result, 120),
        isError: event.isError,
      })
    })
  }
}
```

`ToolExecutionEndEvent` 不在 `@mariozechner/pi-coding-agent` 公共 API 中，在 agent-manager.ts 顶部本地定义。

### 4. `#runAgent()` 中发射 start/end 事件（agent-manager.ts）

- 在 `agent.status = "running"` 后立即发射 `agent:start`
- 在 `finally` 块中，仅当 `agent.id !== "root"` 时发射 `agent:end`，通过 `normalizeActivityStatus()` 将状态映射为 `"completed" | "failed" | "aborted"`

### 5. 活动流 Widget 扩展（activity-feed.ts）

核心数据结构：

```typescript
interface ActivityLine {
  lineKey?: string       // Composite key: `agentId:toolCallId`，避免跨 agent 碰撞
  pendingResult?: boolean // 标记是否等待 tool_result 回填
  text: string
}
```

#### 5.1 Widget 面板（实时）

- 使用 `ctx.ui.setWidget("agent-activity", lines, { placement: "belowEditor" })` 渲染
- 本地维护 `activeChildCount`（通过 `agent:start`/`agent:end` 事件增减），避免反复调用 `manager.listAgents()`
- 面板标题行：`── agents (N active) ──`
- 最多展示 9 行事件（`MAX_EVENT_LINES = 9`），buffer 上限 18 行（`MAX_BUFFER_SIZE = MAX_EVENT_LINES * 2`）
- buffer 溢出时优先移除非 `pendingResult` 的行，保留等待 result 回填的 tool_call 行
- `tool_result` 到达时通过 `lineKey`（`agentId:toolCallId`）匹配对应的 `tool_call` 行，原地更新图标（🔧→✅/❌）并追加结果摘要
- 所有子智能体结束后延迟 2 秒（`CLEAR_DELAY_MS`）清空面板

#### 5.2 Toast 通知（即时）

子智能体完成/失败时，立即通过 `ctx.ui.notify()` 弹出 toast：

```typescript
ctx.ui.notify(`${icon} ${event.agentId} ${status}`, status === "failed" ? "warning" : "info")
```

纯 UI 操作，不影响 agent loop，不进入 LLM context。

#### 5.3 对话通知（延迟）

通过 `sendMessage({ customType: "agent-notification", ... }, { triggerTurn: false })` 写入对话历史，但 **延迟到 root agent 空闲后** flush：

- `rootAgentRunning` 标志在 `agent_start` 时置 true，`agent_end` 时置 false
- 通知入队 `pendingNotifications`，仅在 `!rootAgentRunning` 时 flush
- 避免 `sendMessage` 的默认 `deliverAs: "steer"` 行为中断 root agent 流式输出
- 通过 `pi.on("context")` 过滤 `agent-notification` 类型消息，确保不进入 LLM context
- 通过 `pi.registerMessageRenderer()` + `CustomMessageComponent` 自定义渲染

#### 5.4 生命周期管理

| 事件 | 行为 |
|------|------|
| `session_start` | 绑定 ctx，重置所有状态（lines/activeChildCount/pendingNotifications/rootAgentRunning） |
| `session_switch` | 同 `session_start` |
| `agent_start` | `rootAgentRunning = true`；无活跃子智能体时重置 feed |
| `agent_end` | `rootAgentRunning = false`；flush 待发送通知 |
| `session_shutdown` | 清除定时器、通知队列、widget，取消 `onActivity` 订阅 |

### 6. 入口文件修改（index.ts）

```typescript
import { createActivityFeedExtension } from "./activity-feed.js"

const session = await manager.createRootSession({
  extensions: [
    createPlanModeExtension({ workspace: manager.sessionDir }),
    createRuntimeCommandsExtension(manager),
    createInteractPrefixExtension(manager),
    createActivityFeedExtension(manager),
  ],
})
```

### 7. 截断工具函数（agent-manager.ts）

```typescript
// 通用截断：折叠多行为单行，清理控制字符，超长时用 … 截断
export function truncate(value: string, maxLength: number): string

// 将任意值 stringify 后截断（用于 tool 参数）
export function truncateArgs(value: unknown, maxLength: number): string

// 将任意值 stringify 后截断（用于 tool 结果）
export function truncateResult(value: unknown, maxLength: number): string

// 内部：JSON.stringify 或 String() 转换
function stringifyForActivity(value: unknown): string

// 内部：清理不可见控制字符
function sanitizeForActivity(value: string): string
```

## 活动流面板展示效果

```
── agents (2 active) ──────────────────────────
[01_research_a3k9] 🚀 调研 API 设计模式
[01_research_a3k9] 🔧 grep {"pattern":"REST.*API","path":"docs/"}
[01_research_a3k9] ✅ grep -> Found 12 matches in 5 files
[02_draft_b7f2]    🚀 编写初始草稿
[02_draft_b7f2]    🔧 write {"path":"src/api/routes.ts"}
[01_research_a3k9] 🔧 read {"path":"docs/api-spec.md"}
[01_research_a3k9] ✅ read -> # API Specification…
[02_draft_b7f2]    ✅ write -> OK
[01_research_a3k9] ✅ completed
```

## 已解决的设计问题

1. **`ToolExecutionEndEvent` 不在公共 API**：在 agent-manager.ts 本地定义接口，不依赖包导出
2. **跨 agent toolCallId 碰撞**：使用 composite key `agentId:toolCallId` 作为 `lineKey`
3. **`sendMessage` 中断 root agent**：通知队列 + `rootAgentRunning` 守卫 + `ctx.ui.notify()` 即时 toast
4. **`emitActivity` handler 异常隔离**：try-catch 包裹每个 handler
5. **性能**：本地维护 `activeChildCount`，避免每次事件调用 `manager.listAgents()`
6. **LLM context 污染**：`pi.on("context")` 过滤 `agent-notification` 消息
7. **Session 边界**：`session_start`/`session_switch` 时重置所有状态；`session_shutdown` 时释放订阅

## 测试策略

1. **自动化验证**：`pnpm build` + `pnpm typecheck` 通过
2. **手动验证**：spawn 多个子智能体并行执行，观察 widget 面板实时更新、toast 弹出、对话通知延迟写入
