# 技术设计 - Chat Append（Loop 期间用户追加消息）

> **已被取代（2026-09-10，#2529 / 260910-session-message-queue）**：`chat:append` 现在是
> 会话等待队列的入队命令，不再由 agent loop 的 drain 消费普通消息——那个接收点只处理
> 「立即补充」条目，`chat:append:ack` 事件也已移除。本文件的其余部分保留为历史记录。

## 架构概览

本方案在现有 chat 消息流中新增一个轻量旁路：用户发送的补充消息通过 `chat:append` Socket.IO 事件入队，agent loop 在每轮工具执行完成后、下一轮 LLM 调用前检查队列并注入。

```mermaid
sequenceDiagram
    participant FE as Frontend
    participant SIO as Socket.IO Server
    participant Queue as Pending Queue (per-session)
    participant Loop as agent_loop

    FE->>SIO: chat:send (启动 loop)
    SIO->>Loop: engine.chat()
    
    loop 每个 turn
        Loop->>Loop: LLM 调用
        Loop->>Loop: 执行工具
        FE->>SIO: chat:append (补充消息)
        SIO->>Queue: 入队
        SIO->>FE: chat:append:ack
        Loop->>Queue: drain (取出所有消息)
        Loop->>Loop: 注入 user-supplement 消息
        Loop->>Loop: 下一轮 LLM 调用（包含补充内容）
    end
```

## 各层改动

### 1. Core 层 (`core/runtime/`)

**`types.py` — `ToolCallContext`**
- 新增 `drain_pending_user_messages: Callable[[], list[str]] | None` 字段
- 与 `drain_background_tasks` 同模式，由上层注入

**`loop.py` — `agent_loop()`**
- 在所有工具批次执行完成后、`turn_index += 1` 前，调用 `drain_pending_user_messages()`
- 如果有消息，合并为一条 `role: "user"` 的 entry，内容用 `<user-supplement>` 标签包裹
- 通过 `_append_entry()` 写入 conversation 并触发 `on_entry` 回调（确保持久化和投影）

注入格式：
```json
{
  "role": "user",
  "content": "<user-supplement>用户的补充内容</user-supplement>"
}
```

### 2. Host 层 (`host/`)

**`engine.py`**
- 新增 `_pending_user_message_drainer` 属性（可由 server 层注入）
- 新增 `_build_pending_user_message_drainer()` 方法，返回 `session_id -> drainer` 的工厂函数

**`orchestrator/chat.py` — `ChatOrchestrator`**
- 构造函数新增 `pending_user_message_drainer` 参数
- 在 `_call_agent_loop` 构建 `ToolCallContext` 时传入 `drain_pending_user_messages`

### 3. Server 层 (`server/`)

**`deps.py`**
- 新增模块级 `_pending_user_messages: dict[str, list[str]]` 存储（进程内，不持久化）
- 新增 `append_pending_user_message(session_id, message)` —— 追加消息
- 新增 `drain_pending_user_messages(session_id)` —— 取出并清空所有消息

**`socket_schemas/__init__.py`**
- 新增 `ChatAppend` schema（`session_id` + `message`）

**`socketio_handlers.py`**
- 新增 `chat:append` 事件处理器：
  - 校验 payload、session owner 权限
  - 检查是否有活跃 chat task（无则返回错误）
  - 调用 `append_pending_user_message()` 入队
  - 回复 `chat:append:ack` 确认

**在 `init_deps()` 中**
- 在 Engine 构造后设置 `engine._pending_user_message_drainer`，将 server 层队列与 host 层 drainer 连接

### 4. Frontend (`web/`)

**`event-bridge.ts` — `AgentSocket`**
- 新增 `append(sessionId, message)` 方法
- emit `chat:append` 事件
- 同时乐观地向 chat store 添加用户消息气泡

**`use-chat.ts`**
- 新增 `append` callback，返回值包含 `append`

**`ChatInput.tsx`**
- 新增 `onAppend` prop（可选）
- `handleSubmit` 中：当 `isStreaming` 且 `onAppend` 存在时，提取纯文本调用 `onAppend` 而非阻止提交

**`ChatView.tsx`**
- 从 `useChat` 解构 `append`，传给 `ChatInput.onAppend`

## 线程安全与并发

- `_pending_user_messages` 是普通 dict+list，在单进程 asyncio 模型下天然安全（Socket.IO handler 和 agent_loop 在同一 event loop 中交替执行）
- `drain` 使用 `dict.pop()` 原子操作，不存在读写竞态

## 对历史/投影的影响

- 注入的 user-supplement 消息通过 `_append_entry` + `on_entry` 回调持久化到 JSONL 历史
- 前端历史加载时会正常渲染为用户消息气泡
- 流式通道和历史加载保持一致

## 不做的事

- 不支持附件/图片的 append（仅纯文本）
- 不修改 planning 模式行为（planning 模式工具白名单有限，append 仍然生效）
- 不修改 headless 模式行为（headless 通常由程序驱动，append 仍然可用但非典型场景）
- ship-attack 等次要视图暂不接入 `onAppend`
