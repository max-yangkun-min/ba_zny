# 技术设计：Pi Prototype Server 层

## 架构概览

在 pi-prototype 中新增 Server 模块，使用 Hono (Node.js adapter) + Socket.IO 提供 HTTP/WebSocket 服务，完全兼容现有 Python Server 的前端协议。

```mermaid
graph TB
    subgraph "Web Frontend (不改动)"
        FE[React 19 + Vite]
        SC[socket.io-client]
    end

    subgraph "Pi Prototype Server (新增)"
        HONO[Hono REST API]
        SIO[Socket.IO Server]
        BRIDGE[SocketBridge - session.subscribe]
        CONV[MessageConverter]
        AUTH[AuthService - SQLite + JWT]
        SM[SessionManager]
    end

    subgraph "Pi Prototype Core (需少量改动)"
        AM[AgentManager]
        EXT[Extensions]
        SK[SkillClient]
    end

    FE -- "REST /api/*" --> HONO
    SC -- "WebSocket" --> SIO
    SIO -- "chat:send" --> SM
    SM -- "管理" --> AM
    AM -- "session.subscribe()" --> BRIDGE
    BRIDGE -- "Socket.IO emit" --> SIO
    HONO -- "GET /messages" --> CONV
    CONV -- "pi-mono messages → ChatMessage" --> AM
    HONO -- "JWT verify" --> AUTH
    SIO -- "auth callback" --> AUTH
```

## 技术栈

| 组件 | 选型 | 理由 |
|------|------|------|
| HTTP 框架 | Hono + @hono/node-server | 轻量、TypeScript 原生、与 pi-prototype 同生态 |
| WebSocket | socket.io (v4) | 前端已用 socket.io-client ^4.8.0 |
| JWT | jsonwebtoken | Node.js 标准 JWT 库，支持 HS256 |
| 密码哈希 | bcryptjs | 纯 JS 实现 bcrypt，无需 native 编译 |
| 数据库 | better-sqlite3 | 同步 SQLite，与 Python 版一致 |
| 运行时 | Node.js + tsx | 与现有 pi-prototype 一致 |

## 目录结构

```
pi-prototype/src/
├── index.ts                    # CLI 入口 (不变)
├── server.ts                   # NEW: Server 入口
├── server/
│   ├── app.ts                  # NEW: Hono app + Socket.IO 初始化
│   ├── auth.ts                 # NEW: JWT + 用户管理 (SQLite)
│   ├── bridge.ts               # NEW: pi-mono events → Socket.IO 事件桥
│   ├── message-converter.ts    # NEW: pi-mono Message ↔ ChatMessage 转换
│   ├── session-manager.ts      # NEW: 多会话生命周期管理
│   └── routes/
│       ├── auth.ts             # NEW: /api/auth/*
│       ├── sessions.ts         # NEW: /api/sessions/*
│       └── skills.ts           # NEW: /api/skills/*
├── agent-manager.ts            # 已有，需少量改动（见下文）
├── plan-mode.ts                # 已有，需少量改动（增加回调）
├── ask-user-question.ts        # 已有，需改造（支持 Server 模式）
├── skill-client.ts             # 已有，不改动
└── ...
```

## 对现有模块的必要改动

### AgentManager 改动

**问题**: `sessionId` 在构造函数中由 `generateSessionId()` 自动生成，无法从外部指定。Server 的 SessionManager 需要用自己的 session ID 来组织工作目录和映射会话。

**改动方案**: 在 `AgentManagerOptions` 中新增可选字段 `sessionId?: string`，构造函数中有传入时使用传入值，否则保持自动生成。

```typescript
interface AgentManagerOptions {
  workspace?: string
  userId?: string
  model?: Model<any>
  skillClient?: SkillClient
  sessionId?: string  // NEW: 允许外部指定
}

constructor(options: AgentManagerOptions = {}) {
  // ...
  this.sessionId = options.sessionId ?? generateSessionId()
  // ...
}
```

### PlanMode 改动

**问题**: `setExecutingPhase()` 在用户确认计划时调用，但不通知外部。前端需要 `planning:enter` / `planning:exit` 事件。

**改动方案**: `CreatePlanModeExtensionOptions` 新增 `onPhaseChange` 回调：

```typescript
interface CreatePlanModeExtensionOptions {
  workspace: string
  sessionDir: string
  skillClient: SkillClient
  onPhaseChange?: (phase: PlanModePhase, taskCount?: number) => void  // NEW
}
```

在以下位置调用：
- `before_agent_start` 中设置 phase 后调用 `onPhaseChange?.(phase)`
- `setExecutingPhase()` 中调用 `onPhaseChange?.("executing", allSteps.length)`
- `session_start` 恢复 phase 后调用 `onPhaseChange?.(phase)`

### AskUserQuestion 改动

**问题**: 当前 `ctx.hasUI === false` 时直接返回错误。Server 模式下 pi-mono 无 TUI，但需要通过 Socket.IO 向前端提问。

**改动方案**: `createAskUserQuestionExtension` 接受可选的 `inputHandler`：

```typescript
interface AskUserQuestionOptions {
  inputHandler?: (questions: Question[]) => Promise<string[]>
}

export function createAskUserQuestionExtension(
  options: AskUserQuestionOptions = {}
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      // ...
      async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
        const params = rawParams as AskUserQuestionInput

        // Server 模式：通过 inputHandler 转发到前端
        if (options.inputHandler) {
          const answers = await options.inputHandler(params.questions)
          return {
            content: [{ type: "text", text: answers.map((a, i) =>
              formatAnswer(params.questions[i].question, a)).join("\n\n") }],
            details: {},
          }
        }

        // CLI 模式：使用 ctx.ui（现有逻辑不变）
        if (!ctx.hasUI) {
          return { content: [{ type: "text", text: "[错误] 无 UI" }], details: {} }
        }
        // ... 现有逻辑
      },
    })
  }
}
```

### createRootSession 的 extensions 注入问题

**问题**: `createRootSession` 在 root agent 已存在时直接返回（`agent-manager.ts:161-166`），忽略后续传入的 extensions。这意味着 bridge extension 只能在首次创建时注入。

**结论**: 这不是问题。Server 的 SessionManager 在首次创建 AgentManager 时就传入所有 extensions（包括 bridge、plan mode 回调、askUserQuestion handler）。后续 prompt 复用同一个 session，events 已通过 `session.subscribe()` 持续监听。

## 核心模块设计

### 1. Server 入口 (server.ts)

```typescript
// 启动方式: node dist/server.js --workspace ./workspace --port 8927
// 或: tsx src/server.ts --workspace ./workspace
```

职责：
- 解析命令行参数 (workspace, port)
- 创建 Hono app + Socket.IO server
- 绑定到 @hono/node-server 创建的 http.Server
- 启动监听

### 2. 认证模块 (server/auth.ts)

完全复制 Python Server 的认证逻辑：

- **JWT**: HS256 算法，claims 包含 `sub` (user_id) 和 `username`，无过期时间
- **Secret**: 从 `JWT_SECRET` 环境变量读取，默认值 `"agent-dev-secret"`
- **密码**: bcryptjs 哈希
- **存储**: SQLite `users` 表：
  ```sql
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,         -- 12 字符 hex
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,  -- bcrypt hash
    created_at TEXT NOT NULL      -- ISO datetime
  )
  ```
- **数据库位置**: `{workspace}/.pi-server.db`

### 3. 会话管理器 (server/session-manager.ts)

管理多个并发会话的生命周期：

```typescript
class SessionManager {
  private sessions: Map<string, SessionRecord>
  private runningPromises: Map<string, Promise<void>>

  createSession(userId: string, intent?: string): SessionRecord
  getSession(sessionId: string): SessionRecord | undefined
  listSessions(userId: string): SessionInfo[]
  deleteSession(sessionId: string): void
  validateOwnership(sessionId: string, userId: string): SessionRecord | undefined
  getAgentManager(sessionId: string): AgentManager | undefined
  isRunning(sessionId: string): boolean

  // 核心方法：创建 AgentManager + 注入 bridge/plan/askUser extensions
  async ensureAgentManager(
    sessionId: string,
    io: Server,
  ): Promise<AgentManager>

  // 带并发保护的 prompt 执行
  async runPrompt(
    sessionId: string,
    message: string,
    options: PromptOptions,
  ): Promise<void>

  // askUserQuestion 暂停-恢复
  setInputCallback(sessionId: string, resolve: (answer: string) => void): void
}
```

每个会话对应独立的 AgentManager 和工作目录：
```
{workspace}/sessions/{session_id}/
├── .sessions/          # pi-mono 内部 session 数据
├── skills/             # 下载的技能
├── plan.yaml           # 规划模式文件
├── agent_01_xxx/       # 子智能体工作目录
└── ...
```

会话元数据持久化到 SQLite `sessions` 表：
```sql
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  intent TEXT,
  status TEXT NOT NULL DEFAULT 'created',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

**AgentManager 初始化流程**（`ensureAgentManager` 内部）:

```typescript
async ensureAgentManager(sessionId: string, io: Server): Promise<AgentManager> {
  const existing = this.agentManagers.get(sessionId)
  if (existing) return existing

  const session = this.sessions.get(sessionId)!
  const sessionDir = join(this.workspace, "sessions", sessionId)

  const manager = new AgentManager({
    workspace: sessionDir,
    userId: session.userId,
    sessionId,  // 使用外部 session ID
    model: this.model,
    skillClient: this.skillClient,
  })

  // 创建 root session 时注入所有 server 需要的 extensions
  const rootSession = await manager.createRootSession({
    extensions: [
      createPlanModeExtension({
        workspace: sessionDir,
        sessionDir: manager.sessionDir,
        skillClient: manager.skillClient,
        onPhaseChange: (phase, taskCount) => {
          if (phase === "planning") {
            io.to(sessionId).emit("planning:enter", { session_id: sessionId })
          } else {
            io.to(sessionId).emit("planning:exit", {
              session_id: sessionId,
              task_count: taskCount ?? 0,
            })
          }
        },
      }),
      createAskUserQuestionExtension({
        inputHandler: createSocketInputHandler(io, sessionId, this),
      }),
    ],
  })

  // 订阅 pi-mono 流式事件 → Socket.IO
  setupBridge(rootSession, sessionId, io)

  // 订阅子智能体 activity 事件 → Socket.IO
  manager.onActivity((event) => {
    bridgeActivityEvent(event, sessionId, io)
  })

  this.agentManagers.set(sessionId, manager)
  return manager
}
```

### 4. 事件桥 (server/bridge.ts)

核心组件。使用 `session.subscribe()` 监听 pi-mono 的 `AgentSessionEvent`，转换为前端期望的 Socket.IO 事件。

#### pi-mono 事件源

pi-mono 通过 `session.subscribe(listener)` 暴露以下 `AgentEvent` 类型（定义在 `@mariozechner/pi-ai` 的 `types.ts`）：

```typescript
// AgentEvent 的核心子类型
{ type: "agent_start" }
{ type: "agent_end"; messages: AgentMessage[] }
{ type: "turn_start" }
{ type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
{ type: "message_start"; message: AgentMessage }
{ type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
{ type: "message_end"; message: AgentMessage }
{ type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
{ type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean }

// AssistantMessageEvent（流式 token 的核心）
{ type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
{ type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
{ type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
{ type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
{ type: "done"; reason: "stop" | "length" | "toolUse"; message: AssistantMessage }
{ type: "error"; reason: "aborted" | "error"; error: AssistantMessage }
```

#### 完整事件映射

```typescript
function setupBridge(session: AgentSession, sessionId: string, io: Server): void {
  let turnIndex = 0

  session.subscribe((event) => {
    const emit = (eventName: string, payload: Record<string, unknown>) => {
      io.to(sessionId).emit(eventName, { ...payload, session_id: sessionId })
    }

    switch (event.type) {
      case "turn_start":
        turnIndex++
        emit("loop:turn", { turn: turnIndex, loop_name: "root" })
        break

      case "message_update": {
        const ame = event.assistantMessageEvent
        switch (ame.type) {
          case "text_delta":
            emit("llm:content:delta", { content: ame.delta, loop_name: "root" })
            break
          case "thinking_delta":
            emit("llm:thinking:delta", { content: ame.delta, loop_name: "root" })
            break
          case "toolcall_end":
            emit("llm:tool_call:created", {
              id: ame.toolCall.id,
              index: ame.contentIndex,
              loop_name: "root",
              function: {
                name: ame.toolCall.name,
                arguments: JSON.stringify(ame.toolCall.arguments),
              },
            })
            break
          case "done":
            emit("llm:response:done", convertAssistantMessage(ame.message, "root"))
            break
          case "error":
            if (ame.reason === "error") {
              emit("system:error", { message: "LLM response error" })
            }
            break
        }
        break
      }

      case "tool_execution_end":
        emit("tool:result:done", {
          tool_call_id: event.toolCallId,
          loop_name: "root",
          function: { name: event.toolName },
          content: extractToolResultText(event.result),
        })
        break
    }
  })
}
```

#### `llm:response:done` 的转换逻辑

```typescript
function convertAssistantMessage(msg: AssistantMessage, loopName: string) {
  const textParts = msg.content.filter(c => c.type === "text")
  const thinkingParts = msg.content.filter(c => c.type === "thinking")
  const toolCallParts = msg.content.filter(c => c.type === "toolCall")

  return {
    role: "assistant",
    content: textParts.map(t => t.text).join("") || null,
    reasoning: thinkingParts.map(t => t.thinking).join("") || null,
    loop_name: loopName,
    tool_calls: toolCallParts.length > 0
      ? toolCallParts.map((tc, i) => ({
          id: tc.id,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }))
      : undefined,
  }
}
```

#### 子智能体 Activity 事件桥接

```typescript
function bridgeActivityEvent(event: ActivityEvent, sessionId: string, io: Server): void {
  const emit = (eventName: string, payload: Record<string, unknown>) => {
    io.to(sessionId).emit(eventName, { ...payload, session_id: sessionId })
  }

  switch (event.type) {
    case "agent:start":
      emit("skill:start", { skill_id: event.agentId, task: event.task })
      break
    case "agent:end":
      emit("skill:end", {
        skill_id: event.agentId,
        ok: event.status === "completed",
        error: event.error,
      })
      break
  }
}
```

#### 后台任务事件

后台任务事件由 SessionManager 在 `runPrompt` 中通过轮询检测：

```typescript
// 在 prompt 运行期间，定期检查后台任务完成情况
const completedBefore = new Set(manager.listBackgroundTasks()
  .filter(t => t.status !== "running").map(t => t.id))

// prompt 完成后
const completedAfter = manager.listBackgroundTasks()
  .filter(t => t.status !== "running" && !completedBefore.has(t.id))
if (completedAfter.length > 0) {
  io.to(sessionId).emit("bg:tasks_completed", {
    task_ids: completedAfter.map(t => t.id),
    session_id: sessionId,
  })
}
```

`bg:started` 事件需要在 `startBackground` 执行后发出。方案：在 AgentManager 上新增一个 `onBackgroundTaskStart` 回调（类似 `onActivity`），在 `startBackground` 方法末尾调用。

### 5. 消息格式转换 (server/message-converter.ts)

负责将 pi-mono 的消息历史转换为前端 `GET /sessions/{id}/messages` 期望的格式。

#### 消息历史获取

pi-mono 的消息历史通过 `session.agent.state.messages` 获取（类型 `AgentMessage[]`）：

```typescript
interface AgentMessage {
  role: "user" | "assistant" | "toolResult" | string  // 含 custom types
  content: (TextContent | ImageContent | ToolCallContent | ThinkingContent)[]
  timestamp: number
  toolCallId?: string   // toolResult 消息的关联 ID
  customType?: string   // custom entry type
}
```

#### 转换逻辑

```typescript
function convertMessages(
  messages: AgentMessage[],
  planMarkers: PlanMarker[],
): ChatMessage[] {
  const result: ChatMessage[] = []
  let markerIdx = 0

  // 过滤掉 custom 消息（plan mode 注入的提示等），只保留 user/assistant/toolResult
  const filteredMessages = messages.filter(msg =>
    msg.role === "user" || msg.role === "assistant" || msg.role === "toolResult"
  )

  for (let i = 0; i < filteredMessages.length; i++) {
    const msg = filteredMessages[i]

    // 插入时间戳在当前消息之前的 planning markers
    while (markerIdx < planMarkers.length &&
           planMarkers[markerIdx].timestamp <= msg.timestamp) {
      result.push({
        kind: planMarkers[markerIdx].type,
        entry_id: planMarkers[markerIdx].id,
        timestamp: new Date(planMarkers[markerIdx].timestamp).toISOString(),
        data: planMarkers[markerIdx].data,
        loop_name: "root",
      })
      markerIdx++
    }

    if (msg.role === "user") {
      result.push({
        kind: "message",
        role: "user",
        content: extractText(msg.content),
        timestamp: new Date(msg.timestamp).toISOString(),
        entry_id: stableEntryId(msg, i),
        parent_id: null,
        loop_name: "root",
      })
    }

    if (msg.role === "assistant") {
      const text = msg.content.filter(c => c.type === "text").map(c => c.text).join("")
      const reasoning = msg.content.filter(c => c.type === "thinking").map(c => c.thinking).join("")
      const toolCalls = msg.content.filter(c => c.type === "toolCall")

      result.push({
        kind: "message",
        role: "assistant",
        content: text || null,
        reasoning: reasoning || null,
        tool_calls: toolCalls.length > 0
          ? toolCalls.map((tc, j) => ({
              id: tc.id,
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            }))
          : undefined,
        timestamp: new Date(msg.timestamp).toISOString(),
        entry_id: stableEntryId(msg, i),
        parent_id: null,
        loop_name: "root",
      })
    }

    if (msg.role === "toolResult") {
      result.push({
        kind: "message",
        role: "tool",
        content: extractText(msg.content),
        tool_call_id: msg.toolCallId,
        timestamp: new Date(msg.timestamp).toISOString(),
        entry_id: stableEntryId(msg, i),
        parent_id: null,
        loop_name: "root",
      })
    }
  }

  // 追加尾部的 planning markers
  while (markerIdx < planMarkers.length) {
    result.push({
      kind: planMarkers[markerIdx].type,
      entry_id: planMarkers[markerIdx].id,
      timestamp: new Date(planMarkers[markerIdx].timestamp).toISOString(),
      data: planMarkers[markerIdx].data,
      loop_name: "root",
    })
    markerIdx++
  }

  return result
}
```

#### entry_id 策略

使用消息的 `timestamp` + `role` + 序号生成确定性 ID：
```typescript
function stableEntryId(msg: AgentMessage, index: number): string {
  return `${msg.timestamp}-${msg.role}-${index}`
}
```

#### planning marker 获取

PlanMode extension 通过 `pi.appendEntry(PLAN_STATE_ENTRY, { phase })` 写入自定义 entry。在 message-converter 中从 session entries 提取：

```typescript
function extractPlanMarkers(entries: SessionEntry[]): PlanMarker[] {
  return entries
    .filter(e => e.type === "custom" && e.customType === "plan-mode-state")
    .map((e, i) => ({
      type: e.data.phase === "planning" ? "planning_enter" : "planning_exit",
      id: `plan-marker-${i}`,
      timestamp: e.timestamp,
      data: e.data,
    }))
}
```

### 6. Socket.IO 处理 (server/app.ts)

```typescript
// 连接认证
io.use((socket, next) => {
  const token = socket.handshake.auth?.token
  if (!token) return next(new Error("Authentication required"))
  const payload = verifyToken(token)
  if (!payload) return next(new Error("Invalid token"))
  socket.data.userId = payload.sub
  socket.data.username = payload.username
  next()
})

// 事件处理
io.on("connection", (socket) => {
  socket.on("session:subscribe", ({ session_id }) => {
    const session = sessionManager.validateOwnership(session_id, socket.data.userId)
    if (!session) {
      return socket.emit("system:error", { message: "Session not found or access denied", session_id })
    }
    socket.join(session_id)
  })

  socket.on("session:unsubscribe", ({ session_id }) => {
    socket.leave(session_id)
  })

  socket.on("chat:send", async ({ session_id, message, mode }) => {
    // 检查是否有 pending 的 askUserQuestion 等待回复
    if (sessionManager.hasInputCallback(session_id)) {
      sessionManager.resolveInput(session_id, typeof message === "string" ? message : JSON.stringify(message))
      return
    }

    const session = sessionManager.validateOwnership(session_id, socket.data.userId)
    if (!session) {
      return socket.emit("system:error", { message: "Session not found or access denied", session_id })
    }

    if (sessionManager.isRunning(session_id)) {
      return socket.emit("system:error", { message: "Session is already running", session_id })
    }

    io.to(session_id).emit("session:status", { session_id, status: "running" })

    try {
      await sessionManager.runPrompt(session_id, message, { mode, io })
      io.to(session_id).emit("session:status", { session_id, status: "completed" })
    } catch (error) {
      if (isAbortError(error)) {
        io.to(session_id).emit("session:status", { session_id, status: "interrupted" })
      } else {
        io.to(session_id).emit("system:error", { message: String(error), session_id })
        io.to(session_id).emit("session:status", { session_id, status: "failed" })
      }
    } finally {
      io.to(session_id).emit("chat:end", { session_id })
    }
  })

  socket.on("chat:stop", async ({ session_id }) => {
    const session = sessionManager.validateOwnership(session_id, socket.data.userId)
    if (!session) return

    const manager = sessionManager.getAgentManager(session_id)
    if (!manager) return

    // 中止所有运行中的 agent
    const abortPromises: Promise<void>[] = []
    for (const agent of manager.listAgents()) {
      if (agent.status === "running") {
        abortPromises.push(manager.abortAgent(agent.id))
      }
    }
    await Promise.allSettled(abortPromises)
  })
})
```

#### askUserQuestion 暂停-恢复协议

```typescript
function createSocketInputHandler(
  io: Server,
  sessionId: string,
  sessionManager: SessionManager,
): (questions: Question[]) => Promise<string[]> {
  return async (questions) => {
    // 通知前端进入等待状态
    io.to(sessionId).emit("session:status", {
      session_id: sessionId,
      status: "waiting_for_input",
    })

    // 逐个问题等待回复（简化：合并所有问题为一个文本发给前端）
    const questionText = questions.map((q, i) =>
      `${i + 1}. ${q.question}\n${q.options.map((o, j) => `   ${j + 1}) ${o.label} — ${o.description}`).join("\n")}`
    ).join("\n\n")

    io.to(sessionId).emit("user_input:request", {
      session_id: sessionId,
      question: questionText,
      options: questions.flatMap(q => q.options),
    })

    // 等待用户通过 chat:send 回复
    const answer = await new Promise<string>((resolve) => {
      sessionManager.setInputCallback(sessionId, resolve)
    })

    // 将单个回复拆分为多个答案（简化：所有问题用同一个回复）
    return questions.map(() => answer)
  }
}
```

### 7. REST 路由

#### /api/auth/*

| 端点 | 方法 | 请求 | 响应 |
|------|------|------|------|
| `POST /api/auth/register` | POST | `{ username, password }` | `{ token, user: { id, username } }` |
| `POST /api/auth/login` | POST | `{ username, password }` | `{ token, user: { id, username } }` |
| `GET /api/auth/me` | GET | Header: `Authorization: Bearer <token>` | `{ id, username }` |

#### /api/sessions/*

严格匹配 Python Server 的响应格式：

| 端点 | 方法 | 响应格式 |
|------|------|------|
| `GET /api/sessions` | GET | `SessionInfo[]`（含 id, intent, status, created_at, updated_at） |
| `POST /api/sessions` | POST | `{ session_id: string }` |
| `GET /api/sessions/{id}` | GET | `SessionInfo` |
| `DELETE /api/sessions/{id}` | DELETE | `{ deleted: true }` |
| `GET /api/sessions/{id}/messages` | GET | `ChatMessage[]`（包含 planning markers） |
| `GET /api/sessions/{id}/tasks` | GET | `[]`（暂空） |
| `GET /api/sessions/{id}/checkpoints` | GET | `[]`（暂空，但端点必须存在） |
| `POST /api/sessions/{id}/rewind` | POST | 返回 501 `{ error: "Not supported" }` |
| `GET /api/sessions/{id}/background-tasks` | GET | `BackgroundTask[]` |
| `GET /api/sessions/{id}/background-tasks/{task_id}` | GET | `BackgroundTask`（含 output: 最近 N 行） |
| `POST /api/sessions/{id}/background-tasks/{task_id}/stop` | POST | `{ ok: true }` |
| `GET /api/sessions/{id}/files/*` | GET | 文件内容（MIME 自动检测） |

所有带 `{id}` 的端点都验证会话所有权（userId 匹配）。

#### /api/skills/*

| 端点 | 方法 | 响应 |
|------|------|------|
| `GET /api/skills` | GET | `SkillSummary[]`（代理 Skill Registry） |
| `GET /api/skills/{name}` | GET | `SkillDetail` |

### 8. 文件服务

`GET /api/sessions/{id}/files/*`:

1. 解析 wildcard 路径参数
2. 拼接会话工作目录得到 `requestedPath`
3. **安全检查**: `fs.realpath(requestedPath)` 解析符号链接，检查 `resolvedPath.startsWith(sessionDir + path.sep)`
4. 使用 `mime-types` 库检测 MIME 类型
5. 返回文件内容，设置正确的 `Content-Type` header
6. 文件不存在返回 404

## 流式/历史一致性策略

前端有两个数据通道：
1. **流式**: Socket.IO 实时事件 → chat store 累积
2. **历史**: `GET /messages` → chat store 直接加载

一致性保证：
- `message-converter.ts` 输出的 ChatMessage 字段格式与 bridge 累积的最终结果相同
- 字段名、类型、嵌套结构严格一致
- `entry_id` 使用确定性生成（基于 timestamp + role + index），每次加载结果一致
- `loop_name`: 流式阶段由 bridge 准确设置（`"root"`），历史加载统一为 `"root"`
- `kind` 字段：普通消息用 `"message"`，规划标记用 `"planning_enter"` / `"planning_exit"`
- planning markers 在两个通道中位置一致（流式通过 onPhaseChange 回调发送，历史通过 convertMessages 插入）

## 端口与启动

- 默认端口 `8927`（与 Python Server 一致）
- Vite dev proxy 已配置指向 `localhost:8927`，无需修改
- 启动命令: `node dist/server.js` 或 `tsx src/server.ts`

## 新增依赖

```json
{
  "dependencies": {
    "hono": "^4",
    "@hono/node-server": "^1",
    "socket.io": "^4",
    "jsonwebtoken": "^9",
    "bcryptjs": "^3",
    "better-sqlite3": "^11",
    "mime-types": "^2"
  },
  "devDependencies": {
    "@types/jsonwebtoken": "^9",
    "@types/bcryptjs": "^2",
    "@types/better-sqlite3": "^7",
    "@types/mime-types": "^2"
  }
}
```

## 测试策略

### 1. 单元测试

- message-converter.ts 的格式转换（pi-mono Message → ChatMessage，含 planning markers）

### 2. 集成测试 — REST API

- 认证流程（register → login → me → 无效 token 401）
- 会话 CRUD（create → list → get → delete，响应格式校验）
- 消息历史加载（格式正确性）
- 文件服务路径安全（正常路径 200、遍历路径 403、不存在 404）

### 3. 集成测试 — Socket.IO 事件流（端到端）

启动真实 Pi Server，使用 `socket.io-client` 编写自动化测试，验证完整的事件流协议：

**测试流程**:
1. `POST /api/auth/register` 注册测试用户，获取 JWT token
2. 使用 token 建立 Socket.IO 连接
3. `POST /api/sessions` 创建新会话
4. `session:subscribe` 订阅会话 room
5. `chat:send` 发送一条简单 prompt（如 "说你好"）
6. **录制所有收到的 Socket.IO 事件**到有序数组 `recordedEvents: Array<{ event: string, data: any, timestamp: number }>`
7. 等待 `chat:end` 事件到达（超时 60s 失败）
8. 对录制的事件序列进行断言

**事件序列断言（按顺序）**:
```
1. session:status { status: "running" }       — 必须是第一个事件
2. llm:content:delta { content: string } × N  — 至少出现 1 次
   或 llm:thinking:delta × N                  — 可选
3. llm:response:done { role: "assistant", content: string }
                                               — 必须出现 1 次
4. session:status { status: "completed" }      — 必须出现
5. chat:end {}                                 — 必须是最后一个事件
```

**Payload 结构断言**:
- 所有事件的 payload 必须包含 `session_id` 字段，且值等于创建的会话 ID
- `llm:content:delta` 的 `content` 必须是非空 string
- `llm:response:done` 的 `role` 必须是 `"assistant"`，`content` 必须是 string 或 null
- 如果出现 `llm:tool_call:created`，必须包含 `id`、`function.name`、`function.arguments` 字段
- 如果出现 `tool:result:done`，必须包含 `tool_call_id`、`function.name`、`content` 字段
- 如果出现 `llm:tool_call:created`，后续必须有对应 `tool_call_id` 的 `tool:result:done`

**流式/历史一致性断言**:
1. 事件录制完成后，调用 `GET /api/sessions/{id}/messages` 获取历史
2. 从录制的事件中重建最终消息（拼接所有 `llm:content:delta` 的 content）
3. 断言：历史中最后一条 assistant 消息的 `content` === 重建的消息内容
4. 断言：历史中消息的 `role` 序列与事件流产生的 role 序列一致

**异常路径测试**:
- `chat:stop` 测试：发送一条会触发长时间工具调用的 prompt，随后立即 `chat:stop`，断言收到 `session:status { status: "interrupted" }` + `chat:end`，无残留 pending 状态
- 并发保护测试：在 prompt 运行中再次 `chat:send`，断言收到 `system:error { message: "Session is already running" }`
- 未授权测试：用 userA 的 token 订阅 userB 的 session，断言收到 `system:error`

### 4. 手动测试

启动 Pi Server + Web 前端，人工验证：
- 流式输出（逐 token 显示）
- 工具调用（创建 → 结果 → 完成 三阶段）
- 规划模式切换（enter/exit marker 正确显示）
- askUserQuestion 暂停-恢复
- 页面刷新后历史加载与流式结果一致

## 安全考虑

- JWT secret 从环境变量读取，生产环境必须设置强密钥
- 文件服务路径遍历防护：`fs.realpath()` 解析符号链接 + `startsWith(base + sep)` 双重检查
- SQLite 使用参数化查询，防 SQL 注入
- Socket.IO 连接强制 JWT 认证
- Socket.IO 事件处理中校验会话所有权，防止跨用户访问
- chat:send 并发保护，防止同 session 重入
- chat:send / chat:stop 使用 try/finally 保证状态最终一致
