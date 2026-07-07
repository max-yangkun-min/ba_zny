# 设计文档：流式 Projection 前移到前端 SDK

## 架构概览

```
改动前:
Engine Events ──▶ ProjectionBuilder (host)
                  ├─ TurnProjection ──▶ turn:start
                  ├─ PatchEnvelope  ──▶ turn:patch   (每个 patch 含完整 TurnProjection JSON, O(turn_size))
                  └─ TurnProjection ──▶ turn:end
                                       ↓ Socket.IO
                                 Frontend stores

改动后:
Engine Events ──▶ SocketBridge (轻量转发)
                  ├─ 注入 display_name
                  ├─ 剥离 _meta
                  ├─ 50ms 批处理
                  └─ events[] ──▶ turn:events   (原始事件, 每个 ~100-200B)
                                  ↓ Socket.IO
                           ClientProjectionBuilder (agent-kit)
                           ├─ 维护 TurnState
                           └─ 产出 TurnProjection ──▶ chat-store
```

## 后端改动

### SocketBridge 重构 (`server/src/blade_agent/server/bridge.py`)

**移除**流式路径的 `_projection_builder.on_event()` 调用。保留 `_projection_builder` 实例仅用于：
- Viewer room 投影（不改）
- `subscribe` 时的 reconnect 事件回放

**新增**事件队列 + 转发机制：

```python
class SocketBridge:
    _event_buffer: list[dict]          # 当前 turn 的事件缓冲（for reconnect replay）
    _pending_events: list[dict]        # 待发送事件队列（for 50ms batching）
    _flush_handle: asyncio.TimerHandle | None

    async def on_event(self, event: Event) -> None:
        # 1. 控制事件 (chat:start, chat:end 等) 照旧直接转发
        if event.type in _FORWARDED_CONTROL_EVENTS:
            self._forward_control_event(event)

        # 2. 所有事件追加到 reconnect 缓冲
        wire_event = self._to_wire_event(event)  # {type, payload} + display_name 注入 + _meta 剥离
        self._event_buffer.append(wire_event)

        # 3. Delta 事件排队；非 Delta 事件立即 flush
        self._pending_events.append(wire_event)
        if self._is_delta_event(event.type):
            self._schedule_flush()
        else:
            self._flush_now()

        # 4. Viewer room 保持现有 projection 路径
        if self._is_session_shared():
            self._viewer_projection_builder.on_event(event)
            ...

        # 5. Turn 结束时清空 reconnect 缓冲
        if event.type in ("chat:end", "agent:end"):
            self._event_buffer.clear()
```

**`_to_wire_event()`** 负责轻量预处理：
- 注入 `display_name`：对 `llm:tool_call:created` 和 `llm:response:done`，查询 `self._display_name_resolver` 填入
- 剥离 `_meta`：对 `tool:result:done`，从 `content` 中去掉 `_meta` 字段
- 返回 `{type: str, payload: dict}`（丢弃 timestamp，前端不需要）

**`_flush_now()`** 发送 `turn:events`：

```python
def _flush_now(self):
    if not self._pending_events:
        return
    payload = {
        "session_id": self.session_id,
        "events": self._pending_events,
    }
    asyncio.create_task(self.sio.emit("turn:events", payload, room=self._room))
    self._pending_events = []
```

### Subscribe 时的事件回放

```python
# socketio_handlers.py, on session:subscribe
if bridge._event_buffer:
    await sio.emit("turn:events", {
        "session_id": session_id,
        "events": bridge._event_buffer,
    }, to=sid)
```

### Socket 事件类型变更 (`server/socket_schemas/`)

新增 `TurnEventsPayload` schema：

```python
class TurnEventsPayload(TypedDict):
    session_id: str
    events: list[dict]  # [{type: str, payload: dict}, ...]
```

## 前端改动

### ClientProjectionBuilder (`web/packages/agent-kit/src/react/projection/builder.ts`)

TypeScript 版的 ProjectionBuilder，核心状态机。与后端版本对应但简化（不处理历史重建）。

**核心结构**：

```typescript
interface TurnState {
  turnId: string
  loopId: string
  kind: "message" | "compaction"
  role: "user" | "assistant" | "system"
  status: TurnProjection["status"]
  blocks: ContentBlock[]
  toolCalls: ToolCallProjection[]
  model: string | null
  usage: Record<string, unknown> | null
  durationMs: number
  startedAt: string | null
  contextWindow: number
  memoryRefs: MemoryRef[] | null
  parentForkToolCallId: string | null
  // compaction fields...
}

type ProjectionEvent =
  | { type: "turn:upsert"; turn: TurnProjection }
  | { type: "turn:remove"; turnId: string }

class ClientProjectionBuilder {
  private activeTurns = new Map<string, TurnState>()
  private latestTurns = new Map<string, TurnProjection>()
  private loopDescriptions = new Map<string, string>()
  private pendingChildPauses = new Map<string, ChildPauseInfo>()
  private pendingMemoryRefs = new Map<string, MemoryRef[]>()
  private sequence = 0

  /** 处理一批原始事件，返回需要更新的 TurnProjection 列表 */
  processBatch(events: RawEvent[]): ProjectionEvent[] {
    const results: ProjectionEvent[] = []
    for (const event of events) {
      const result = this.processEvent(event)
      if (result) results.push(...(Array.isArray(result) ? result : [result]))
    }
    return results
  }

  private processEvent(event: RawEvent): ProjectionEvent | ProjectionEvent[] | null {
    switch (event.type) {
      case "loop:turn": return this.onLoopTurn(event.payload)
      case "llm:content:delta": return this.onContentDelta(event.payload)
      case "llm:thinking:delta": return this.onThinkingDelta(event.payload)
      case "llm:tool_call:created": return this.onToolCallCreated(event.payload)
      case "llm:response:done": return this.onResponseDone(event.payload)
      case "tool:result:done": return this.onToolResultDone(event.payload)
      case "tool:approval:required": return this.onToolApprovalRequired(event.payload)
      case "loop:tool_ui": return this.onToolUi(event.payload)
      case "loop:tool_bridge": return this.onToolBridge(event.payload)
      case "mode:change": return this.onModeChange(event.payload)
      case "plan:status:update": return this.onPlanStatusUpdate(event.payload)
      case "chat:end": return this.onChatEnd(event.payload)
      case "agent:start": return this.onAgentStart(event.payload)
      case "agent:end": return this.onAgentEnd(event.payload)
      case "loop:child_pause": return this.onChildPause(event.payload)
      case "loop:ask_user_answer": return this.onAskUserAnswer(event.payload)
      case "memory:inject:done": return this.onMemoryInject(event.payload)
      case "workspace:changed": return this.onWorkspaceChanged(event.payload)
      case "user:message": return this.onUserMessage(event.payload)
      // compaction events
      case "compaction:start":
      case "compaction:progress":
      case "compaction:end":
      case "compaction:abort":
      case "compaction:error":
        return this.onCompactionEvent(event.type, event.payload)
      // system notifications
      case "bg:started":
      case "bg:tasks_completed":
        return this.onSystemNotification(event.type, event.payload)
      default: return null
    }
  }

  /** 从 REST 加载的 turns 初始化状态（reconnect 后恢复） */
  initializeFromHistory(turns: TurnProjection[]): void {
    // 记录各 loop 的 latest turn，用于后续增量事件的正确衔接
  }

  /** 重置所有状态 */
  reset(): void { ... }
}
```

**关键简化（相比后端版本）**：
- 不需要 stream buffer 和 50ms 节流（事件到达时已经是批量的）
- 不需要 `model_dump()` / JSON 序列化（直接构建 JS 对象）
- 不处理历史重建（REST API 直接返回 TurnProjection[]）
- Sequence 使用本地递增计数器

### TurnState 辅助 (`web/packages/agent-kit/src/react/projection/state.ts`)

```typescript
function snapshot(state: TurnState, sequence: number): TurnProjection {
  return {
    id: `${state.loopId}:${state.turnId}`,
    sequence,
    turn_id: state.turnId,
    loop_id: state.loopId,
    kind: state.kind,
    role: state.role,
    status: state.status,
    blocks: [...state.blocks],
    tool_calls: [...state.toolCalls],
    model: state.model,
    usage: state.usage,
    duration_ms: state.durationMs,
    started_at: state.startedAt,
    context_window: state.contextWindow,
    memory_refs: state.memoryRefs,
    parent_fork_tool_call_id: state.parentForkToolCallId,
    // ... compaction fields
  }
}
```

注意：`snapshot()` 只做 shallow copy 列表（blocks、toolCalls 内的元素视为不可变），避免深拷贝开销。这与后端的优化策略一致（#1142）。

### event-bridge 集成 (`web/packages/agent-kit/src/react/sockets/event-bridge.ts`)

**新增** `turn:events` 监听器，替代 `turn:start` / `turn:patch` / `turn:end`：

```typescript
// _bindStoreHandlers() 内
socket.on("turn:events", ({ session_id, events }) => {
  const sessionId = this._resolveSessionId(session_id)
  if (!sessionId) return

  this._ensureStreaming(sessionId)

  // 喂给 ProjectionBuilder
  const projectionEvents = this._builder.processBatch(events)

  // 应用到 store
  for (const pe of projectionEvents) {
    if (pe.type === "turn:upsert") {
      useChatStore.getState().upsertTurn(sessionId, pe.turn)
    }
  }

  // 处理副作用（tool_bridge dispatch, workspace_changed 等）
  for (const event of events) {
    this._applyRawEventSideEffects(sessionId, event)
  }
})

// turn:end 保留但简化
socket.on("turn:end", ({ session_id }) => {
  // 仅用于结束 streaming 状态，不再携带 TurnProjection
  const sessionId = this._resolveSessionId(session_id)
  if (sessionId) {
    this._flushPendingTurnPatches()
  }
})
```

**副作用处理**从 `_applyProjectionSideEffects`（基于 blocks）改为 `_applyRawEventSideEffects`（基于 events）：
- `workspace:changed` → invalidate file tree queries
- `loop:tool_bridge` → dispatch to GIS store / parent bridge
- `loop:tool_ui` → push to UI store artifact preview
- `bg:started` / `bg:tasks_completed` → runtime store

### Socket 类型更新 (`web/packages/agent-kit/src/client/types/socket-events.ts`)

```typescript
interface ServerToClientEvents {
  // 移除:
  // "turn:start": (payload: TurnProjectionPayload) => void
  // "turn:patch": (payload: PatchEnvelopePayload) => void
  // 新增:
  "turn:events": (payload: { session_id: string; events: RawEvent[] }) => void
  // 保留但简化:
  "turn:end": (payload: { session_id: string; turn_id?: string; loop_id?: string; status?: string }) => void
  // ... 其他事件不变
}

interface RawEvent {
  type: string
  payload: Record<string, any>
}
```

## 文件清单

### 后端修改

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `server/src/blade_agent/server/bridge.py` | 重构 | 核心改动：事件转发替代 projection 构建 |
| `server/src/blade_agent/server/socket_schemas/__init__.py` | 修改 | 新增 TurnEventsPayload |
| `server/src/blade_agent/server/socketio_handlers.py` | 修改 | subscribe 时 replay event buffer |

### 前端新增

| 文件 | 说明 |
|------|------|
| `web/packages/agent-kit/src/react/projection/index.ts` | 模块入口 |
| `web/packages/agent-kit/src/react/projection/builder.ts` | ClientProjectionBuilder 主逻辑 |
| `web/packages/agent-kit/src/react/projection/state.ts` | TurnState + snapshot |
| `web/packages/agent-kit/src/react/projection/helpers.ts` | 工具结果处理、child pause 等辅助函数 |

### 前端修改

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `web/packages/agent-kit/src/react/sockets/event-bridge.ts` | 重构 | 消费 turn:events + 集成 ProjectionBuilder |
| `web/packages/agent-kit/src/client/types/socket-events.ts` | 修改 | 新增 turn:events 类型 |
| `web/packages/agent-kit/src/react/schemas/projection.ts` | 可能修改 | 新增 RawEvent 类型 |

### 测试

| 文件 | 说明 |
|------|------|
| `web/packages/agent-kit/tests/react/projection/builder.test.ts` | ClientProjectionBuilder 单元测试 |
| `tests/test_projection_streaming.py` | 后端集成测试需适配新协议 |

## 不变的部分

- `host/src/blade_agent/host/projections/` — 全部保留，REST API 和 viewer room 仍使用
- `web/packages/agent-kit/src/react/stores/chat-store.ts` — `upsertTurn`/`materialize` 不变，它接收的仍是 `TurnProjection`
- `web/packages/agent-kit/src/react/hooks/use-chat.ts` — 不变
- REST API `GET /messages` — 不变

## 风险与缓解

1. **前端 ProjectionBuilder 与后端逻辑不一致**：移植时逐个事件类型对照后端代码，用相同的测试用例验证
2. **重连时事件缓冲区内存**：单个 turn 的事件量通常在 20-200 个（~50KB-500KB），100 并发 session ≈ 5-50MB，可接受
3. **Viewer room 未改**：viewer room 仍用后端 projection，性能瓶颈在 viewer 端不变。后续 Phase 迁移
