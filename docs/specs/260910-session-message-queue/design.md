# 技术设计 - 会话消息队列

## 1. 架构概览

队列是**服务端领域能力**，浏览器只是它的一个视图。运行调度复用既有的 chat 运行入口（`chat:send` 处理器 + `_chat_send_lock` + `bg` + `engine._chat_operation`），不新建 agent 生命周期。

```mermaid
sequenceDiagram
    participant FE as 前端 (SDK / 内置 Web)
    participant SIO as Socket.IO
    participant Q as SessionMessageQueueService
    participant DB as session_message_queues / queued_chat_messages
    participant RUN as chat 运行 (chat:send 无连接启动)

    FE->>SIO: chat:append {session_id, message, client_request_id}
    SIO->>Q: enqueue(...)
    Q->>DB: INSERT pending + revision+1
    Q->>SIO: chat:queue:updated (room=session_id)
    SIO-->>FE: ack = 权威快照
    Q->>Q: request_dispatch(session_id)
    alt 会话空闲且未暂停
        Q->>DB: UPDATE status=claimed, execution_id (条件更新)
        Q->>RUN: chat_send(sid=None, {message})
        RUN->>RUN: engine._chat(...)
    end
    RUN->>Q: on_run_finished(status)
    Note over RUN,Q: completed → dispatch_next；interrupted/failed → pause_if_active
```

分层：

| 层 | 模块 | 职责 |
| --- | --- | --- |
| 持久化 | `server/session_message_queue.py` `SessionMessageQueueStore` | 表读写、条件更新（原子领取）、revision 提升 |
| 领域 | `server/session_message_queue.py` `SessionMessageQueueService` | 状态机、冲突判定、快照、暂停/恢复、运行结束处理 |
| 传输 | `server/socketio_handlers.py` | Socket.IO 命令薄委托；无业务判定 |
| 调度 | `server/socketio_chat_handlers.py` | 无连接启动运行；运行结束回调 |
| 消费 | `server/deps.py` | `drain_pending_user_messages`（补充接收点）与 `append_pending_user_message`（内部通知）接到服务 |
| 客户端 | `web/packages/agent-client` | 队列状态、操作、revision 判定（SDK 与内置 Web 共享） |
| 界面 | `web/packages/agent-react` `SessionQueuePanel` | 共享展示与交互；内置 Web 直接复用 |

## 2. 数据设计

新增两张平台表（`server/src/blade_agent/server/db_models.py`，与 `blade_agent.host.db_models.Base` 共用 metadata；SQLite 由 `create_all` 自动建表，PostgreSQL 走一个新的 Alembic revision，`down_revision = "d9e0f1a2b3c4"`）。

```text
session_message_queues
  session_id (PK)  revision INT  paused BOOL  pause_reason TEXT  updated_at TEXT

queued_chat_messages
  id TEXT PK (qm_<uuid4hex[:12]>)   session_id TEXT   client_request_id TEXT NULL
  position INT   content TEXT   version INT   status TEXT
  target_run_id TEXT NULL   execution_id TEXT NULL   error TEXT NULL
  created_at TEXT   updated_at TEXT
  UNIQUE(session_id, client_request_id)   INDEX(session_id, position)
```

- `content` 为本期支持的纯文本正文（附件/知识库引用不在本期范围）。字段名不做 `payload` JSON 包装：本期只有文本，多层 JSON 只是让每个读写点都要多一次序列化。
- `client_request_id` 唯一约束提供重试幂等；旧客户端不传时为 `NULL`，`UNIQUE` 在 SQLite/PostgreSQL 下允许多行 `NULL`。
- 状态机：

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue
    pending --> claimed: dispatch_next（领取并启动新运行）
    pending --> delivering: deliver_to_active_run（立即补充）
    delivering --> consumed: 运行接收点消费
    delivering --> pending: 目标运行结束仍未消费（退回，不丢）
    pending --> cancelled: 用户删除
    claimed --> consumed: 运行收尾（成功、失败或中断）
    consumed --> [*]: 已进入聊天记录
    cancelled --> [*]
```

- 队列视图（快照 `items`）只包含 `pending` 与 `delivering`；`claimed` / `consumed` / `cancelled` 退出队列，已消费的消息只出现在聊天记录里。
- `revision` 随任何队列变更（入队、编辑、重排、删除、补充、领取、暂停/恢复）单调递增，用于客户端丢弃过期快照与重排的乐观并发校验。
- `version` 是条目级版本，用于编辑/删除/补充的乐观并发校验。

## 3. 事务与并发

- 每个变更在单个事务内完成：读当前队列行 → 校验（状态、version、revision）→ 写条目 → `revision += 1` → 提交 → 再广播快照。**先提交后广播**，广播失败不影响已提交的事实。
- PostgreSQL 下用 `host/db.py::lock_session_transaction(session, session_id)`（`pg_advisory_xact_lock`）串行化同一会话的队列写入；SQLite 在读取版本前执行 `BEGIN IMMEDIATE` 取得写锁，防止先读后写的并发覆盖。
- 领取用条件更新保证跨进程唯一：`UPDATE ... SET status='claimed', execution_id=? WHERE id=? AND status='pending'`，`rowcount == 1` 才算领取成功；失败方直接放弃，不重试。
- 队列服务对同一会话的领取到启动过程做互斥，避免广播和启动准备期间再次领取。领取事务检查暂停，`chat:send` 在既有 `_chat_send_lock` 内再次检查暂停和等待回答状态；`bg` 与 engine 的运行 reservation 负责既有运行互斥。
- 不宣称 exactly-once 外部副作用：领取失败会退回 `pending`，但运行启动后的业务副作用仍由既有运行语义负责。

## 4. 服务端接线

### 4.1 无连接启动运行

`server/socketio_chat_handlers.py` 的 `chat:send` 处理器已经封装了运行生命周期：bridge 建立、`_chat_send_lock` 领取、`_chat_operation` 预留、`bg` 注册、终态收尾、`finally` 清理。为让服务端在没有浏览器连接时也能启动一轮，把它扩展为 **`sid: str | None`**：

- `sid is None` 表示服务端发起：跳过 owner 校验、跳过 `_pending_chat_send_ownership`（无客户端可归属），所有 `to=sid` 的定向回执改走 `_emit_to_requester(sio, sid, event, payload)`（`sid` 为空时不发送），房间广播（`room=session_id`）不变。
- 队列调度通过 `register_chat_send_handler` 返回的处理器反向注册给队列服务：`service.set_run_starter(chat_send)`，队列服务只依赖 `Callable[[str | None, dict], Awaitable[dict | None]]`，不 import socket 模块。
- 这样运行只有一份实现，终态归类、流式与历史一致性、`finally` 收尾都不会出现第二套。

### 4.2 运行结束处理

在 `_run().finally` 清理完 `bg`（`_finalizing_chat_tasks.discard` 与 `bg.pop` 之后）时，按终态调用队列服务：

| 终态 | 处理 |
| --- | --- |
| `completed` | `dispatch_next`（未暂停时领取下一条并启动） |
| `interrupted` / `failed` | `pause_if_active(reason)`，不领取下一条 |
| `paused`（等待用户回答） | 不领取也不暂停；用户回答后走 `chat:send`，其结束仍回到本表 |

运行标识由服务端生成（`run_<uuid4hex[:12]>`），在 `_run` 开始时登记到 `_active_chat_runs[session_id]`，`finally` 中清除。补充投递用它与 `target_run_id` 绑定，避免投递给旧运行的补充被后一轮误消费。

### 4.3 停止即暂停

`stop_session()`（Socket 与 REST 共用）在取消任务**之前**调用 `pause_if_active(session_id, reason="user_stop")`：只在该会话还有 `pending`/`delivering` 条目时写入暂停。这样"停止已经线性化"之后的任何 `dispatch_next`（包括本轮 `finally` 触发的）都会看到暂停并放弃领取。停止入口不止按钮一处，统一走这个函数。

### 4.4 补充接收点

`deps.py` 里注入给 agent loop 的两个回调改为队列服务实现：

- `drain_pending_user_messages(session_id)` → `consume_supplements(session_id, run_id=_active_chat_runs.get(session_id))`：只取 `delivering` 且 `target_run_id` 为空或等于当前运行标识的条目，标记 `consumed` 后返回正文。写库失败时返回空列表并记日志，绝不在内存里伪造消费成功。普通 `pending` 条目**不参与** drain，只能由调度器领取。
- `append_pending_user_message(session_id, message)` → 有活动运行时插入 `delivering`（`target_run_id = None`，由当前运行的接收点消费），否则插入 `pending`；两者都先持久化，失败即抛错，不再有"写库失败仍算成功"的内存兜底。内部通知（`routes/_agent_board_notify.py`）语义不变。

### 4.5 Socket.IO 命令

全部 owner 校验 + 跨实例转发（`SocketSessionRouteProxy` 新增一个通用转发方法 + `_FORWARDED_EVENTS` 加入 `chat:queue:updated`），薄委托同一个服务：

| 事件 | 载荷 | 语义 |
| --- | --- | --- |
| `chat:queue:list` | `{session_id}` | 查询快照 |
| `chat:append` | `{session_id, message, client_request_id?}` | 入队（幂等） |
| `chat:queue:update` | `{session_id, item_id, expected_version, message}` | 编辑正文 |
| `chat:queue:reorder` | `{session_id, expected_revision, ordered_ids}` | 重排 |
| `chat:queue:cancel` | `{session_id, item_id, expected_version?}` | 删除等待消息 |
| `chat:queue:deliver` | `{session_id, item_id, expected_version}` | 立即补充 |
| `chat:queue:resume` | `{session_id}` | 继续执行 |

ack 统一为 `{"status": "ok" | "conflict" | "error", "message"?: str, "queue": <快照>}`；广播事件 `chat:queue:updated` 载荷即快照本体：

```text
QueueSnapshot = {session_id, revision, paused, pause_reason, items}
QueueItem = {id, content, position, version, status, created_at, updated_at, target_run_id?, error?}
```

`chat:append` 不再包含"无活动任务时降级为 `chat:send`"的分支：入队后由 `request_dispatch` 统一决定是否立刻启动，语义等价但走同一条持久化路径。旧 1.0.x SDK 的两个 ack 形状（`list` 的 `items`、`cancel` 的 `cancelled`）作为兼容字段保留，其余新字段只在 1.1.x 使用。

### 4.6 启动恢复与会话删除

- `app.py` lifespan 在 `stale_chat_recovery` 之后调用 `queue_service.recover_after_restart(...)`：由 `SessionServiceRoute` 判定本实例拥有的会话（未启用路由时即全部），把仍有活动条目的会话置为暂停（`pause_reason="server_restart"`），并把 `delivering` 与 `claimed` 条目退回 `pending`——重启后这两类条目的运行已经不存在，不退回就既不会执行也不会出现在用户能看到的队列里。**不自动续跑**：暂停状态要求用户点「继续执行」。
- 一轮任务收尾时，通过具体 `queue_item_id` 将该条目从 `claimed` 标记为 `consumed`，成功、失败和中断均不再进入重启恢复集合；剩余 `pending` 条目按终态继续或暂停。只有进程在收尾前退出的 `claimed` 才属于结果待核对的恢复条目。
- 如果一轮结束没有留下任何终态（`chat:end` 丢失等），队列既不同样接续也不假装成功：按 `pause_reason="run_unknown"` 暂停，保留剩余消息等用户确认。
- `DELETE /api/sessions/{session_id}` 在删除会话后调用 `queue_service.delete_session_queue(session_id)`，清理两表数据；后续不再领取。

### 4.7 旧数据与旧客户端

- 旧的 `pending_chat_messages`（无状态、无顺序、无确认）由新的 Alembic 迁移搬迁为普通等待消息，并把这些会话置为暂停（`server_restart`），然后删除旧表；升级不会静默重跑可能已被消费的消息。SQLite 部署由 `create_all` 建新表，旧表不再被任何代码读写（不迁移旧行）。
- `chat:queue:list` / `chat:queue:cancel` 的 ack 形状改为统一快照：1.0.x SDK 的 `listQueue()` / `cancelQueued()` 会退化为返回空列表 / `false`，不会报错。这是本期唯一对旧客户端的降级点，与服务端不对 SDK 做版本校验的既有约定一致（不新增版本门）。

## 5. 客户端设计

### 5.1 共享判定（`@blade-hq/agent-client`）

新增 `src/session/queue.ts`：队列类型、`shouldApplySnapshot(current, next)`（revision 比较）、`canEditItem` / `canDeliverItem` / `canCancelItem`、`describeQueueConflict`、以及 `SessionQueueOps`（把命令名与 ack 解析集中一处）。SDK 与内置 Web 同时引用这些判定，样式与排版各自实现（沿用仓库对两份聊天 UI 的既有约定）。

`AgentSession` 增加 `queue` 状态切片与操作：`queueMessage`（入队）、`updateQueuedMessage`、`reorderQueuedMessages`、`cancelQueuedMessage`、`deliverQueuedMessage`、`resumeQueue`、`refreshQueue`；`on("chat:queue:updated")` 用 `shouldApplySnapshot` 过滤后替换切片。原来 fire-and-forget 的 `append()` / `queue()` / `listQueue()` / `cancelQueued()` 一并删除：入队只有 `queueMessage` 一条路径，带 ack、幂等重试与冲突反馈，不再有第二条"没有结果反馈"的入队通道。

`chat:queue:list` / `chat:append` 的 ack 类型登记在同一处 `ACK_EVENTS`，`socket-events.ts` 由 `gen:types` 生成（CI 有 `gen:types:check` 门）。

### 5.2 界面

- `packages/agent-react/src/components/SessionQueuePanel.tsx`：纯展示组件（props = 快照 + 回调 + 冲突提示），折叠、上移/下移、拖动排序、原地编辑、删除、立即补充、已暂停与继续执行。SDK 的 `ChatSurface`/`AgentChat` 与内置 Web 的 `ChatView` 都渲染它。
- **冲突保留正文**：只有本次保存的成功回执可以清理对应草稿；快照中的条目消失、状态变化或 version 提升不能证明本次保存成功。此时展示独立的保留草稿，允许「作为新消息排队」或放弃修改。
- **暂停和输入确认**：暂停或仍有等待条目时，空闲输入也走队列，服务端阻止普通 `chat:send` 绕过暂停（提问回答除外）。SDK 输入框等待入队确认期间禁止重复提交；两份输入框只在当前正文仍等于提交时的正文时清理，保留等待确认期间的新修改。
  - 后续修正：这条"客户端自己挑 `chat:append`"的判定已下沉到服务端——输入框一律走同一条发送路径，由 `chat:send` 按会话运行状态决定直接执行还是入队。见 `docs/specs/260911-queued-send-routing/design.md`。
- 两份 `ChatInput` 删除 `sendMode` 与「直接插入 / 排队执行」开关：空闲时提交即发送，运行中提交即入队。内置 Web 保留了附件/知识库引用在运行中不可排队的提示（保留输入，不丢字段）。

## 6. 测试策略

- 后端状态机（`tests/test_session_message_queue.py`）：入队幂等、快照顺序、编辑/重排/删除的乐观并发冲突、原子领取只成功一次、补充消费与未消费退回、停止暂停的线性化、重启恢复暂停、内存兜底已移除。
- Socket 层：`chat:queue:*` 命令的 ack 形状与冲突返回、`chat:append` 的入队与调度、旧 ack 兼容字段。
- 前端：`agent-client` 的 revision 丢弃与冲突保留草稿；`agent-react` 的队列面板交互（上移/删除/继续执行）与输入框不再有模式开关。
- 构建与类型：`pnpm -F @blade-hq/agent-client gen:types:check`、两个 SDK 的 typecheck/test、`apps/web` 的 typecheck/build。

## 7. 安全与边界

- 队列读写一律要求会话 owner；共享查看者不可见等待消息，广播只发 owner 房间。
- 服务端发起运行不伪造客户端身份，不持久化浏览器令牌；跨实例只转发到 owner，owner 不可用即失败。
- 队列数据随会话删除清理；不在队列里保存附件二进制或密钥。

## 8. 不做的事

见 `requirements.md` 的「不做什么」。补充实现层面的取舍：不新增 REST 队列路由（本期消费者只有 Socket.IO，REST 只会成为无消费者的第二套入口，`SessionRouteProxy` 已能覆盖将来新增路径）；不新增环境变量；不引入外部队列服务。
