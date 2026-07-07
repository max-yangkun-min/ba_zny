# 需求文档：流式 Projection 前移到前端 SDK

## 简介

后端 `ProjectionBuilder` 在流式推理时每 50ms 执行一次 `state.snapshot()` + `model_dump(mode="json")`，将完整 `TurnProjection`（含所有已累积的 blocks、tool_calls）序列化为 JSON dict，开销为 O(turn_size)。本次改动将流式路径的 projection 构建移到前端 SDK (`@blade-hq/agent-kit`)，后端直接转发原始 Event，消除服务端序列化瓶颈。

## 关键决策

### D-01: Wire 协议

新增 `turn:events` Socket.IO 通道，后端发送原始 Event 批次。

- 替代当前 `turn:patch`（每个 patch 携带完整 TurnProjection 快照）
- 移除 `turn:start`（前端从 `loop:turn` 事件自行派生）
- 保留 `turn:end`，但负载简化为 `{ session_id, turn_id, loop_id, status }`（不含完整 TurnProjection）
- `chat:start`, `chat:end`, `session:updated` 等控制事件保持不变
- `turn:events` 负载格式：`{ session_id, events: Array<{ type: string, payload: Record<string, any> }> }`

### D-02: 后端事件批处理

保留 50ms 时间窗口做事件队列化，不做 projection 构建：

- Delta 事件（`llm:content:delta`, `llm:thinking:delta`, 带 `arguments_delta` 的 `llm:tool_call:created`）排入队列
- 非 Delta 事件立即触发队列 flush（连同自身一起发出）
- 每 50ms 强制 flush 一次（尾部刷新）
- 后端不再在此路径调用 `ProjectionBuilder.on_event()` 或 `model_dump()`

### D-03: 前端 ClientProjectionBuilder

在 agent-kit SDK 内部实现 TypeScript 版 ProjectionBuilder：

- 位置：`web/packages/agent-kit/src/react/projection/`
- 消费原始 Event，维护 per-loop TurnState，产出 TurnProjection 变更
- 替代当前 event-bridge 中对 `turn:start/turn:patch/turn:end` 的处理逻辑
- 对 SDK 使用者（useChat、ChatView 等）完全透明——产出同样的 TurnProjection

### D-04: Display name 注入

后端在转发事件前，为 `llm:tool_call:created` 和 `llm:response:done` 事件的 tool_calls 注入 `display_name` 字段（来自 ToolRegistry）。前端不需要维护工具名映射表。

### D-05: `_meta` 提取策略

- 后端 `chat_history.py` 已在持久化时提取 `_meta.bridge` 和 `_meta.ui` 并发出 `loop:tool_bridge` / `loop:tool_ui` 事件
- 前端 ProjectionBuilder 使用这些事件构建 tool_bridge / tool_ui blocks
- 后端 SocketBridge 在转发 `tool:result:done` 时剥离 `_meta` 字段，避免前端重复解析

### D-06: 重连机制

- 后端维护 per-session 事件缓冲区（当前 streaming turn 的事件列表）
- 客户端 subscribe 时，后端先 replay 缓冲区中的事件，然后切换到实时转发
- Turn 结束时清空缓冲区（已完成的 turn 由 REST API 覆盖）
- REST 历史 API (`GET /messages`) 不变——仍由后端 ProjectionBuilder 返回 TurnProjection[]

### D-07: Viewer room

- 本次先保持 viewer room 使用后端 ProjectionBuilder（维持现状）
- 后续可迁移为和主通道相同的 raw event 方案
