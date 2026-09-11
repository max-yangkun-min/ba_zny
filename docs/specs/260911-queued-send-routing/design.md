# 技术设计 - 运行中提交的排队判定下沉到服务端

日期：2026-09-11。相关 issue：#2529（会话消息队列）后续修正。

## 1. 背景与问题

消息队列（`docs/specs/260910-session-message-queue/`）上线后，"运行中提交是否入队"由前端各自判断：

- 内置 Web：`ChatInput` 在 `isStreaming || queue.paused || queue.items.length > 0` 时改走 `chat:append`；
- SDK：`AgentChat` 在 `queue.paused || queue.items.length` 时改走 `queueMessage()`，`ChatInput` 在 `isStreaming` 时改走 `onAppend`。

这些条件都是客户端对"会话是否在跑"的猜测，边界上必然选错。已观察到的缺陷：智能体提问后会话已进入 `waiting_for_input`（不在运行），但等待队列里还有条目（或队列处于暂停态），此时从输入框发出的作答被判成"入队"——消息永远等不到调度（`paused` 终态既不接续也不暂停），用户既没能作答、也没被告知。

## 2. 设计

队列是服务端领域能力，浏览器只是它的视图，所以**入队与否由服务端按运行状态判定**。客户端只保留两种声明能力：

- 输入框提交时在 `chat:send` 上带 `queue_when_running: true`，表示"会话在跑就帮我排队"；
- 队列面板的编辑/重排/删除/立即补充/继续执行继续走 `chat:queue:*`。

```mermaid
sequenceDiagram
    participant FE as 前端输入框
    participant SIO as chat:send
    participant Q as SessionMessageQueueService
    FE->>SIO: chat:send {message, queue_when_running: true, client_request_id}
    alt 会话在跑（bg 里本实例发起的运行）
        SIO->>Q: enqueue(正文, client_request_id)
        Q->>SIO: 权威快照
        SIO-->>FE: {status: "queued", running: true, ...快照}
        Note over FE: 撤回乐观消息，队列面板接手
    else 队列已暂停且正文可排队
        SIO->>Q: enqueue(正文, client_request_id)
        SIO-->>FE: {status: "queued", running: false, ...快照}
    else 空闲 / 等待回答
        SIO->>SIO: 照常直接执行（等待回答时正文即作答）
        SIO-->>FE: {status: "accepted"}
    else 其他运行占着会话 / 不可排队的正文
        SIO-->>FE: {status: "error", message: "当前回复尚未结束，请稍后再发送"}
    end
```

`chat:append` 的语义不变：它仍然是"入队一条等待消息"，由队列面板的动作使用。

## 3. 协议

`ChatSend` 新增可选字段：

| 字段 | 类型 | 默认 | 语义 |
| --- | --- | --- | --- |
| `queue_when_running` | bool | `false` | 客户端声明"会话在跑就把这条消息放进等待队列"。是否入队仍由服务端判定 |

`ChatSendAck` 新增一种成功状态（ack 模型本就允许额外字段）：

| status | 附带字段 | 语义 |
| --- | --- | --- |
| `queued` | `running`、`session_id`、`revision`、`paused`、`pause_reason`、`items`（快照与 `chat:append` 的权威快照同形） | 消息已进等待队列 |

`running` 是**做这次判定时**该会话是否有运行的权威答案（与 §4 用的谓词同一份）。客户端据此对齐流式标记，不再拿提交前的本地快照回写——本地快照会顶掉这期间到达的 `chat:start` / `chat:end`。

`QueueAck.status` 的联合类型同步加上 `"queued"`、并补上 `running?: boolean`，`parseQueueAck` 把 `queued` 当作成功并解析快照（`@blade-hq/agent-client` 的生成类型与 `public-api.md` 由 `gen:types` / `update-api` 维护）。

## 4. 服务端判定

在 `chat:send` 已有的 `_chat_send_lock` 临界区里判定，保证与运行生命周期原子：

1. **会话被一轮运行占着**（`bg` 有未完成的运行，或引擎自己有正在跑的 chat）：`queue_when_running`、正文可排队、**且这一轮是 `chat:send` 生命周期发起的运行**（`active_chat_run_id` 有登记）→ 入队并返回 `queued`（`running: true`）。判据必须是这份"会推进队列"的凭据，不能只看 `bg`：看板引导/任务、浏览器扩展聊天、恢复会话、GIS 分析也会登记 `bg`，但它们结束时不经过 `_handoff_to_queue`，排进去就是躺着不动（见「不做的事」）。
2. **队列已暂停**：同样入队（`running: false`）。带作答载荷（`askuser_answer`）的续答、以及"会话正在等待回答"的提交不受暂停影响——作答被排进暂停队列等于永远送不到。
3. **空闲**：不排队，照常执行。
4. **其余占着会话的运行 / 不可排队的正文**：明确拒绝。客户端发起的一律以 ack 返回 `{"status":"error","message":"当前回复尚未结束，请稍后再发送"}`——**不发 `system:error`**：那会被客户端当成整轮失败，把一个正常运行的会话标成 `failed`。队列调度发起的运行（`sid=None`）没有连接可回执，返回 `None` 让调度器按"并发争用"放弃本轮、不暂停队列。

**可排队**（`_queued_message_text`）：仅纯文本，且会话不在等待回答。队列条目只存正文，所以带附件形态（非字符串 message）、知识库引用、`whatif`、回放决策、续答载荷、临时环境变量、headless 输出契约的请求一概不改道，仍返回错误——静默丢弃这些字段比拒绝更糟。

服务端发起的运行（`sid=None`，队列调度）永远不参与排队判定。

客户端原来的 `queue.items.length > 0` 条件被去掉：队列调度在上一轮结束时会立刻领取下一条，正常不存在"空闲但仍有等待条目"的稳定状态，而它恰好把"等待回答 + 队列里还有旧条目"变成了作答被囤积的场景。顺序由队列自身的逐条接续保证，不需要前端再猜。

## 5. 兼容性

- `queue_when_running` 默认 `false`：不带该字段的客户端（含 1.0.x 存量接入方，以及页面里直接调用 `send()` 的业务入口，如任务栏的"停止后台任务"、技能编辑器的"加资源"）**行为不变**——运行中在客户端本地就被拒绝，不会把正在跑的一轮打成失败。
- 新增的 `queued` 状态只会发给带了该字段的调用方；不带字段时不可能收到它。
- 已知的可见变化：运行中被拒绝时的文案由 `Session already has an active chat` 改为 `当前回复尚未结束，请稍后再发送`（原本只对没走前端拦截的调用可见）。
- 已知限制：带 `app_context` 的 SDK 调用（宿主用了 `attachApp({ getContext })`）永远排不了队，运行中提交会拿到拒绝并保留草稿——队列条目只存正文，上下文带不过去。
- 已知限制：改道排队会丢掉这次提交的 `mode`/`model`/`thinking_override`/`reasoning_level`——队列条目只存正文，那一轮按会话当前配置执行。这是队列本来的语义（旧的 `chat:append` 路径同样如此），不是本次引入的。
- 已知限制：客户端用**同一个** `client_request_id` 重发 `chat:send` 时，如果那条等待消息已经执行过（`claimed`/`consumed`），服务端按 `(session_id, client_request_id)` 幂等地返回当前快照、不会新建条目，ack 里的快照因此可能不含这一条。仓库内客户端每次提交都生成新的 UUID 且不重试 `chat:send`（只有 `chat:append` 会带幂等键重试），所以不可达；第三方 socket 客户端需要自己保证重发语义。
- 不新增任何版本校验，符合仓库既有约定。

## 6. 客户端行为

两份平行实现（`web/packages/agent-client/src/session/agent-session.ts` 与 `web/apps/web/src/agent/sockets/event-bridge.ts`）都：

- 只有调用方显式声明 `queueWhenRunning` 时才带 `queue_when_running`；未声明的调用方保持"客户端本地拒绝运行中提交"的原有行为（`send()` / `AgentSocket.send` 的既有前置检查带 opt-in 例外）；
- 收到 `queued` 时撤回乐观用户消息、把 ack 里的快照装进队列状态（`withQueue` / `setQueueSnapshot`）；`running` 是**判定时刻**的快照，可能已被这期间到达的 `chat:end` 顶掉，所以只拿它撤销乐观流式置位（`running !== true` → 置回非流式），绝不用它把流式标记顶上去；
- 收到 `accepted` 时保持原路径（乐观消息等 `chat:start` 对账）。

另外两处共同的修正：

- "修好上一轮收尾"的等待逻辑（`ensureIdleBeforeSend` / `_ensureSessionIdleBeforeSend`，它会在 `chat:end` 后 3 秒内发 `chat:stop`）在客户端已知有运行在跑时直接跳过。运行中的 `chat:stop` 会取消正在跑的那一轮并暂停消息队列——排队提交绝不能顺带把任务停了。
- 压缩中（compaction）仍然在客户端拦住，因为队列承载不了它。

排队入口按宿主给：`queueWhileRunning` 只有渲染了队列面板的宿主才打开（内置 Web 的主聊天传 `true`，SDK 的 `ChatSurface` 按 `queuePanel` 是否存在推导），`queueWhenRunning` 也由同一个宿主在自己的提交回调里声明——共享的 `useChat` 不默认声明，否则没有面板的宿主（成果模式左右栏、App Dev 工作台）会把消息排进看不见的队列。两处 `ChatInput` 删除"运行中改走 onAppend"的分支与 `queueWhileIdle` 传参；无面板宿主保持"运行中不能提交 + 提示等一等"。运行中带附件/知识库引用仍在客户端提前提示并保留草稿，作为 UX 兜底（服务端同样会拒绝）。停止请求还在路上时不再受理提交。

## 7. 测试策略

- 服务端（`tests/test_server_socketio_handlers.py`）：运行中带 flag 改道入队并回权威快照与 `running`；不带 flag 仍拒绝；队列暂停且空闲时入队；等待回答时直接执行（含队列暂停的作答）；引擎自有的运行（`has_running_chat`）明确拒绝且不入队；带知识库引用或非文本 message 时拒绝且不入队。
- `agent-client`（`tests/agent-session.test.ts`）：`queued` ack 撤回乐观消息、装快照、按 `running` 撤销流式标记；暂停态改道不留流式标记；`running: true` 不能把已经结束的运行重新置为流式中；未声明 `queueWhenRunning` 的运行中提交在本地被拒且不发包；上一轮刚结束时提交不会触发 `chat:stop`。
- 内置 Web（`src/agent/sockets/event-bridge.test.ts`）：排队 ack 的撤回与快照、本地拒绝、`chat:stop` 跳过、过期 `running` 不回顶，覆盖第二份实现。
- 内置 Web 的接线（`src/agent/hooks/use-chat.test.tsx`、`ChatView.test.tsx`）：共享 hook 不默认声明入队；渲染了队列面板的主聊天在提交时声明 `queueWhenRunning`。
- 两端 `ChatInput` 测试：有面板时运行中提交仍走同一条发送路径；无面板时不提供排队入口；带附件时不可提交。
- 门禁：`pnpm typecheck`、`pnpm lint`、`pnpm api:check`、`gen:types:check`、两个 SDK 与 `apps/web` 的相关 vitest。

## 8. 不做的事

- 不改动 `chat:append` 的语义，不新增 REST 队列路由。
- 不改动队列状态机、暂停原因与重启恢复。
- 不把队列收尾交接补到引擎侧：直接调用 `engine.chat` 的运行目前不入队（见 §4），修它需要给 host → server 增加运行结束回调，超出本改动范围。
- 不引入"立即补充"的自动判定：补充仍由用户在队列面板显式触发。
- 不处理 MCP Apps 卡片的默认折叠（另行处理）。
