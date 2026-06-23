# 技术设计

## 架构概览

本次改动不重做现有 headless 执行机制。现有链路已经支持 `chat:send(headless=true)`、`submit_result`、`chat:end.result`、Socket.IO 事件和 payload log。本设计只补齐外部系统可观测运行所缺的三件事：

1. SDK 支持在外部已知的 `session_id` 上运行 headless。
2. SDK 提供便捷入口，成功返回 `{ session_id, result }`。
3. 系统把单次运行标识 `chat_run_id` 显式暴露给外部，用于关联 `chat:end`、实时事件和 LLM payload。

```mermaid
sequenceDiagram
    participant App as 外部系统
    participant SDK as TypeScript SDK
    participant Server as Socket.IO / REST
    participant Host as ChatOrchestrator
    participant Logs as PayloadLogStore

    App->>SDK: createSession 或 runWithSession()
    SDK->>Server: POST /api/sessions
    Server-->>SDK: session_id
    SDK-->>App: session_id 可立即用于订阅
    App->>SDK: subscribe session_id
    SDK->>Server: session:subscribe
    SDK->>Server: chat:send(headless=true, session_id)
    Server->>Host: engine.chat(headless=true)
    Host->>Host: 生成 chat_run_id
    Host-->>Server: turn:start / turn:patch / turn:end
    Server-->>SDK: 实时事件
    Host->>Logs: LLM payload 写入 session_id + chat_run_id
    Host-->>Server: chat:end(result, chat_run_id)
    Server-->>SDK: chat:end
    SDK-->>App: result / session_id / chat_run_id
    App->>Server: GET /api/sessions/{session_id}/payloads
    Server-->>App: payload 摘要，含 chat_run_id
```

## 现状与增量边界

已有能力：

- `HeadlessResource.run()` 会先创建 session，再通过 Socket.IO 发送 `chat:send`。
- `chat:send` 已支持 `headless` 和 `output_schema`。
- `_run_chat` 内部已经生成 `chat_run_id`，并通过 trace header 写入 payload detail。
- `chat:end` 在 headless 下已经携带 `result`。
- `GET /api/sessions/{session_id}/payloads/{payload_id}` 已返回 `chat_run_id`。

缺口：

- `HeadlessResource.run()` 成功返回值不暴露 `session_id`。
- SDK 没有“在指定 session 上运行”的 headless 方法。
- `chat:end` 未显式携带 `chat_run_id`，外部只能事后从 payload detail 间接推断。
- payload 列表摘要不含 `chat_run_id`，外部要逐条拉详情才能按运行分组。

## API 设计

### TypeScript SDK

在 `web/packages/agent-kit/src/client/resources/headless.ts` 扩展 `HeadlessResource`。

保留现有方法：

```ts
run<T = unknown>(prompt: string, options?: HeadlessRunOptions): Promise<T | string>
```

新增 session-first 方法：

```ts
export interface HeadlessRunInSessionResult<T = unknown> {
  session_id: string
  chat_run_id: string | null
  result: T | string
}

async runInSession<T = unknown>(
  sessionId: string,
  prompt: string,
  options?: HeadlessRunOptions,
): Promise<T | string>
```

语义：

- 不创建 session。
- 调用前确认 socket 已连接。
- 自动 `session:subscribe`。
- 发送 `chat:send`，payload 使用调用方传入的 `session_id`。
- 继续沿用现有 `normalizeResult()` 逻辑，返回业务结果。
- 错误对象 detail 中包含 `session_id` 和尽可能包含 `chat_run_id`。

新增便捷返回 trace 元数据的方法：

```ts
async runWithSession<T = unknown>(
  prompt: string,
  options?: HeadlessRunOptions,
): Promise<HeadlessRunInSessionResult<T>>
```

语义：

- 内部创建 session。
- 用新 session 调 `runInSession` 的共享底层实现。
- 成功返回 `{ session_id, chat_run_id, result }`。
- 失败时抛 `HeadlessError`，detail 包含已创建的 `session_id`。

为避免重复实现，内部抽一个私有方法：

```ts
private runTracked<T>(
  sessionId: string,
  prompt: string,
  options: HeadlessRunOptions,
  returnEnvelope: boolean,
): Promise<T | string | HeadlessRunInSessionResult<T>>
```

现有 `run()` 改为：

```ts
const { session_id } = await this.client.sessions.createSessionWithRequest(...)
return this.runTracked(session_id, prompt, options, false)
```

这样兼容现有返回类型。

### Socket.IO 事件

扩展 `chat:end` payload：

```ts
interface ChatEndPayload {
  session_id?: string | null
  status?: string | null
  result?: unknown
  finish_reason?: string | null
  chat_run_id?: string | null
}
```

Host 在构造 `end_payload` 时加入：

```python
end_payload["chat_run_id"] = chat_run_id
```

适用范围：所有 chat run 都可携带，不仅 headless。交互式前端可忽略该字段。

实时 `turn:*` 事件暂不强制新增 `chat_run_id`。现有事件中部分 payload 已带 `chat_run_id`，但 TurnProjection 类型主键仍是 `turn_id` / `loop_id` / `session_id`。外部系统以 `session_id` 订阅实时事件，以 `chat:end.chat_run_id` 和 payload log 完成运行级归档。

### REST payload log

扩展 `GET /api/sessions/{session_id}/payloads` 返回摘要，在每条 summary 中加入 `chat_run_id`：

```json
{
  "id": "payload-id",
  "seq": 1,
  "chat_run_id": "uuid",
  "model": "...",
  "started_at": "...",
  "duration_ms": 123
}
```

实现改动：

- `PayloadLogStore.list_payloads()` SQL 增加 `p.chat_run_id`。
- `_payload_summary()` 返回 `chat_run_id`。
- `GET /api/sessions/{session_id}/payloads/{payload_id}` 已有 `chat_run_id`，保持不变。

这样外部系统只需一次 payload 列表请求即可按 `chat_run_id` 分组，再按需拉详情。

## 数据流

### session-first 可观测调用

```mermaid
flowchart TD
    A[外部系统创建或选择 session_id] --> B[订阅 session:subscribe]
    B --> C[调用 headless.runInSession]
    C --> D[SDK 发送 chat:send headless=true]
    D --> E[Host 执行并生成 chat_run_id]
    E --> F[Socket 实时 turn 事件]
    E --> G[PayloadLogStore 记录 chat_run_id]
    E --> H[chat:end 携带 result + chat_run_id]
    H --> I[SDK 返回业务结果]
    I --> J[外部按 session_id/chat_run_id 查询 messages 和 payloads]
```

### 便捷调用

```mermaid
flowchart TD
    A[外部调用 runWithSession] --> B[SDK 创建 session]
    B --> C[SDK 运行 headless]
    C --> D{成功?}
    D -->|是| E[返回 session_id + chat_run_id + result]
    D -->|否| F[抛 HeadlessError detail 含 session_id]
```

## 模块改动

### `web/packages/agent-kit/src/client/resources/headless.ts`

改动点：

- 新增 `HeadlessRunInSessionResult` 类型。
- 新增 `runInSession()`。
- 新增 `runWithSession()`。
- 抽出共享执行逻辑，避免 `run()` 和新方法复制 socket 监听代码。
- 在 `onChatEnd` 中读取 `payload.chat_run_id ?? null`。
- timeout / system:error / chat:end failed 的 `HeadlessError.detail` 统一包含 `{ session_id, chat_run_id?, event? }`。

兼容要求：

- `run()` 的 overload 和成功返回值不变。
- `normalizeResult()` 逻辑不变。
- 已有测试中 `client.headless.run("run") resolves "done"` 不变。

### `web/packages/agent-kit/src/client/types/socket-events.ts`

该文件是生成文件。实现时应优先修改后端 socket schema 后重新生成类型；不要只手改生成区。若当前项目没有方便的生成脚本，再按既有维护方式补最小字段。

字段：

- `ChatEndPayload.chat_run_id?: string | null`

### `host/src/blade_agent/host/orchestrator/chat.py`

当前 `_run_chat` 已生成 `chat_run_id`，并在结束后调用 `finish_chat_tracing()`。只需在 `end_payload` 中显式加入：

```python
end_payload = {
    "status": status,
    "duration_ms": duration_ms,
    "finish_reason": loop_result.finish_reason,
    "chat_run_id": chat_run_id,
}
```

不改变 `status`、`result`、`finish_reason` 的现有语义。

### `server/src/blade_agent/server/socket_schemas/__init__.py`

`ChatEndPayload` schema 增加：

```python
chat_run_id: str | None = None
```

如果当前 schema 对 `result` 仍依赖 extra 字段，也应显式保留或补齐 `result` 字段，保证 SDK 类型生成稳定。

### `host/src/blade_agent/host/sessions/payload_log_store.py`

`list_payloads()` 从：

```sql
SELECT p.id, p.seq, p.model, ...
```

改为：

```sql
SELECT p.id, p.seq, p.chat_run_id, p.model, ...
```

同时调整 `_payload_summary()` 下标并返回 `chat_run_id`。

### `web/packages/agent-kit/src/client/resources/sessions.ts`

如果 `PayloadSummary` 类型存在或后续新增 payload log resource，应补充：

```ts
chat_run_id?: string | null
```

当前 SDK 没有 payload logs resource，可暂不新增资源方法；外部可用 `client.json()` 访问。若要更完整，可新增 `PayloadLogsResource`，但不作为本需求首要范围。

## 兼容性

- 不新增 server REST 同步运行接口。
- 不改变 `chat:send` 的 headless 执行语义。
- 不改变 Web 端交互式聊天行为。
- 不改变现有 `headless.run()` 成功返回值。
- `chat:end.chat_run_id` 是新增可选字段，旧客户端会忽略。
- payload 列表新增字段是向后兼容 JSON 扩展。

## 安全设计

- `runInSession(sessionId, ...)` 不绕过权限校验。实际 `chat:send` 仍走 `_require_session_owner()`。
- payload log API 仍复用现有 `_check_session_owner()` 和 `_check_payload_owner()`。
- `chat_run_id` 是技术关联标识，不包含用户信息、业务对象 ID 或密钥。
- `HeadlessError.detail` 不应包含完整 prompt、完整 payload request body 或 token。
- `session_id` 只返回给已认证调用方；下载、历史、payload 查询仍由现有鉴权控制。

## 测试策略

### SDK 单元测试

覆盖 `web/packages/agent-kit/tests/blade-client.test.ts`：

1. `runInSession()` 不创建 session，只发送指定 `session_id`。
2. `runInSession()` 成功返回业务结果，兼容 schema 和无 schema 两种路径。
3. `runWithSession()` 成功返回 `{ session_id, chat_run_id, result }`。
4. `run()` 现有返回值不变。
5. `chat:end(status=failed)` 抛错，错误 detail 含 `session_id` 和 `chat_run_id`。
6. timeout 时发送 `chat:stop`，错误 detail 含 `session_id`。
7. 并发两个 session 时，事件按 `session_id` 过滤，不串结果。

### Host / Server 测试

1. `_run_chat` 发出的 `chat:end` payload 包含 `chat_run_id`。
2. `ChatEndPayload` schema 接受并类型化 `chat_run_id`。
3. 非 headless 普通聊天仍可正常发出 `chat:end`，新增字段不影响前端。

### Payload log 测试

1. `list_payloads(session_id)` 返回 `chat_run_id`。
2. 同一 session 多个 `chat_run_id` 的 payload 可按该字段分组。
3. `get_payload()` 详情中的 `chat_run_id` 与列表一致。

### 手动验证

1. 外部创建 session，订阅 socket，调用 `runInSession()`，确认运行中收到 `turn:*`。
2. `chat:end` 到达后记录 `chat_run_id`。
3. 调 `GET /api/sessions/{session_id}/messages` 能看到本次运行历史。
4. 调 `GET /api/sessions/{session_id}/payloads`，按 `chat_run_id` 能筛出本次运行的 LLM 请求。

## 风险与取舍

- **不把所有 `turn:*` 强制打上 `chat_run_id`**：TurnProjection 当前面向 UI 会话渲染，运行级归档可通过订阅时的 `session_id` 和结束时的 `chat_run_id` 结合 payload log 完成。若未来需要跨同一 session 并发多 run，再扩展 TurnProjection。
- **不新增 payload logs SDK resource**：首版目标是解决可观测运行主链路，REST API 已存在。后续可补 `client.payloads.list(sessionId)` 提升易用性。
- **`runWithSession()` 返回 envelope，`run()` 保持老返回值**：避免破坏现有调用方，同时给新调用方明确选择。
- **同一 session 并发 headless run 不作为推荐用法**：现有会话历史和 UI 投影天然按 session 串行更清晰。外部需要强隔离时应每次创建独立 session。

## 文档更新

需要更新 SDK 使用文档，明确三种调用方式：

```ts
// 兼容旧用法：只要结果
const result = await client.headless.run("生成摘要")

// 推荐可观测用法：先拿 session，再订阅，再运行
const { session_id } = await client.sessions.createSessionWithRequest({ intent: "生成摘要" })
socket.emit("session:subscribe", { session_id })
const result = await client.headless.runInSession(session_id, "生成摘要")

// 便捷用法：结果 + session 元数据
const run = await client.headless.runWithSession("生成摘要")
console.log(run.session_id, run.chat_run_id, run.result)
```
