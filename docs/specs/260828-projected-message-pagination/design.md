# 技术设计

## 结论

分页单元是完整历史产生的 `TurnProjection`，不是 raw history entry。Server 每次先用补齐 parity 的 Python `ProjectionBuilder.from_history()` 生成权威投影，再按稳定 turn anchor 切页。客户端只合并稳定 turn，不缓存或重投影 raw entries。

当前 main 的 Python history、TS history 与 TS live projection 还不完全等价：Python 缺少 post-chat follow-up/成果与归档明细，并且没有 native provider assistant fold。补齐并验证三通道 parity 是 endpoint 的任务 0；在此之前不得把 Python 输出作为分页契约，也不得用 sidecar 在 endpoint 外拼回字段。

这项取舍会读取并投影完整 Server 历史，但只传输和渲染一页。它优先保证语义正确和客户端简单；若以后 Server 投影本身成为瓶颈，应另做投影 checkpoint/index，而不是让 raw projection state 跨网络分页。

## 架构

```mermaid
flowchart LR
  H[HistoryStore 完整可见历史] --> P[Python ProjectionBuilder]
  P --> T[全局 TurnProjection 序列]
  T --> S[按稳定 turn_id anchor 切页]
  S --> R[REST projected page]
  R --> M[agent-client 共享 page reducer]
  W[Socket.IO live turns] --> M
  M --> A[AgentSession / 内置 Web store]
  A --> U[normal / lite / developer / SDK ChatSurface]
```

## Server API

保留旧接口：

- `GET /api/sessions/{session_id}/messages`：继续返回 raw entries，供 `getSessionTurns()`、公开分享、导出和非聊天分析入口使用。

新增接口：

```http
GET /api/sessions/{session_id}/turns?limit=40&before=turn-id-80
```

响应：

```json
{
  "turns": [],
  "next_before": "turn-id-40",
  "current_mode": "planning"
}
```

- `turns` 来自完整投影的切片，保留全局 `sequence`。
- `before` 是一个稳定 `turn_id` anchor，语义是“返回它之前的 turns”；省略时返回最新页。`next_before` 是本页首个 turn 的 ID，没有更早历史时为 `null`。
- 普通 append、tool result、annotation、post-chat follow-up 与 native final fold 都不得改变既有 canonical turn identity；parity/property tests 证明旧 anchor 在 append 后仍指向相同边界。
- rewind/checkout 后 anchor 找不到时返回明确的 cursor-invalid 响应；客户端推进 epoch 并重新安装最新页，不静默 clamp 到另一段历史。
- `limit` 有较小默认值和上限，非法/负值返回 422。
- Server 先捕获一次 `store.active_branch`，同一个 `branch_tip` 同时用于 projection 和 `engine.get_mode()`；`current_mode` 不从 display page 推断。
- viewer/project member 继续走 `_get_readable_session`；非 owner 在 projection 前使用已脱敏的只读 history view，避免 `context_content` 进入输出。
- 构造 builder 时使用 `engine.display_name_for_tool`，保证历史工具名与 live 一致。

命令恢复使用独立接口：

```http
GET /api/sessions/{session_id}/turn-commands
```

它从同一 branch 的可见 raw history 按原始顺序提取 normalized command log：

```ts
interface HistoricalCommand {
  deliveryId: string
  toolCallId?: string
  action: string
  payload?: unknown
}
```

不能从最终 display turns 反推命令顺序，因为 `tool_bridge` 会回挂到更早的 owner turn。SDK bootstrap 与最近页并行请求 commands；最近页安装和房间订阅不等待 command log。Server 把持久化 tool_bridge entry ID 作为 canonical `deliveryId` 同时写入历史 command log 与 live `ContentBlock.delivery_id`，SDK 据此跨通道去重；因此没有 toolCallId 的命令和两条内容相同的累计命令也都有独立、稳定身份。旧投影缺少 deliveryId 时只做 best-effort 内容去重，不扩展成第二套兼容状态机。内置 Web 不请求该接口。

## 客户端契约

`SessionsResource.getSessionTurnsPage()` 返回 camelCase：

```ts
interface SessionTurnsPage {
  turns: TurnProjection[]
  nextBefore: string | null
  currentMode: "planning" | "executing"
}
```

旧 `getSessionTurns()` 不变。新契约不公开 `rawEntries`。

## 共享 page reducer

`agent-client` 内部提供两个纯函数，Web 与 SDK 共用：

```ts
prependOlder(current, page)
replaceWindow({ current, page, liveRevisionAtStart, liveRevisions })
```

共同规则：

1. `turn_id` 是唯一身份，page `sequence` 只负责完整时间线排序，不充当内容新鲜度。
2. 每个 controller 在 live upsert 时推进单调 revision，并记录 `turn_id -> revision`；分页/REST 写入不推进 live revision。
3. `prependOlder` 保留当前同 ID turn 的内容，但使用 page 的权威 sequence；其余 page turns 加入后按 sequence 排序、按 ID 去重。
4. `replaceWindow` 丢弃旧 display window，只保留 revision 大于请求起点的 live turns；同 ID 冲突使用 live 内容和 page sequence。
5. `nextBefore: string | null` 是唯一分页真值，`hasOlderHistory` 从它派生。
6. mode 完全独立：请求开始捕获 `modeRevision`，只有 revision 未变化才安装 page `currentMode`；`setTurns`/`withTurns` 在分页路径禁止从不完整 turns 反推 mode。

不再存在 raw range、gap detection、retained prefix、live-only tail、absorbed identity 或跨页 projection state。

## 生命周期

### 首次打开

1. 请求最新 projected page；SDK 同时启动独立 command log 请求。
2. 安装 recent page 和 `currentMode`。
3. 用 page 最大 sequence seed live projector，再加入 Socket.IO 房间并 resume；同 ID replay 通过 reducer/upsert 去重。

### 加载更早页

1. 同一会话只允许一个 older request；authoritative replace 在途时禁止 older request。
2. 请求 `before=nextBefore`。
3. epoch/cursor 仍匹配时用 `prependOlder` 合并并更新 nullable cursor。

### terminal repair

terminal repair 是 authoritative replace：使旧 older request 失效、请求并安装最新 window、重置 cursor。已加载旧页可以丢弃并按需重载，避免一次长 run 新增超过一页时留下永久缺口。请求期间到达的 live turns 由 revision 规则保留。

同一会话的 authoritative replace 严格串行；每个操作在执行和提交时检查 timeline epoch。一次失败只影响自己且不截断队列，因此较新的失败不会淘汰已经成功安装的窗口。每次 replace 都推进 paging generation，使此前 older request 失效；repair 响应自身不以 paging generation 判断新鲜度。

### rewind / checkout

同步推进 epoch、清除 cursor 并标记 replace in flight；旧 older/repair 响应全部丢弃。权威最新页成功后用 `replaceWindow` 安装；失败时保留可见快照但保持分页禁用。显式再次 reload、下一次 terminal repair 或 reconnect 都可以恢复。

### reconnect

重新订阅后做一次 `replaceWindow`。已加载的旧页丢弃并按需重载；订阅后到达的 live turns 按 revision 规则保留。安装 page 后用其最大 sequence seed live projector，保证后续 live-only tail 排在 window 之后。

## UI 触发

- normal、lite、developer 和 SDK MessageList 共享 `{ nextBefore, loadingOlder, loadOlder }` 状态语义，但各自在真实滚动容器实现触发和锚点；不得假设一个 DOM hook 能覆盖四种 scroller。
- `IntersectionObserver` 只负责进入顶部区域的触发；每页提交后显式检查 `scrollHeight <= clientHeight`，若仍 underfilled 且 cursor 非空则串行加载下一页。
- 请求失败时吞掉 rejection、保留现有窗口并允许用户离开/重新进入 sentinel 或显式 retry；持续相交不得自动无上限重试。
- prepend commit 前捕获当前首个可见稳定 `turn_id` 的 viewport offset，commit 后恢复同一 turn；找不到时才用 commit 当下的 height delta，不能使用请求开始时的 scrollTop。
- normal 沿用 StickToBottom/virtualizer anchor，lite 沿用 TanStack Virtual anchor，developer 使用原生 overflow anchor，SDK 沿用 use-stick-to-bottom anchor。developer 即使本页只有 child turns，也必须渲染 sentinel。

## 覆盖面

### 调用方

- 内置 Web 首次会话加载、terminal repair、rewind/checkout、重连、向上滚动。
- SDK `SessionHub` bootstrap/reconnect、`AgentSession` terminal repair/load older。
- normal/lite/developer 与 SDK ChatSurface。

### 保持全量的消费者

- share、导出、反馈定位、ChatInput 计划读取、Software Factory/preview/浮窗等一次性分析入口继续调用旧 `getSessionTurns()`；本 PR 不偷偷截断它们。

### 输入形态

先建立 entry 支持矩阵并补齐 Python/TS/live parity：message/tool result、child pause/ask answer、tool UI/bridge、mode、context、compaction 完整字段、post-chat follow-up/成果/反馈、native provider fold、rewind branch。新增分页测试在这些依赖的 raw 边界处切页，并断言“完整投影后切片”等于 endpoint page。

本 worktree 没有产品运行期 `.sessions.db`/Blade history JSONL；可见 `/tmp` JSONL 是 daemon harness 原始日志，进入 Blade HistoryStore 前还会转换，因此设计以仓库的真实 HistoryStore fixture 与现有流式-历史 parity 测试为准，不把 daemon 日志误当 REST 输入。

## 测试策略

- Python：三通道 projection parity、turn-id cursor 边界/失效、append anchor stability、同 branch page+mode、访问控制/context redaction、raw command 顺序、所有跨 raw 边界投影。
- agent-client：资源 schema、prependOlder/replaceWindow reducer、live/mode/request revisions、AgentSession bootstrap/older/terminal/rewind/reconnect、command 顺序。
- agent-react：sentinel、underfill、失败重试、scroll anchor。
- Web：normal/lite/developer 触发、session store epoch/paging generation、event bridge terminal/reconnect、流式更新优先。
- 性能：长历史与大型 external tool result fixture 下记录旧全量响应和新 recent page 的响应体、浏览器投影量及首屏时间；Server 全量 materialize 仍为 O(N)，如实报告。
- 契约：`pnpm api:check`、workspace typecheck、新增 Python/TS/live projection parity。

## 安全与兼容

- 沿用 `_get_readable_session`，不改变鉴权。
- viewer 不返回 `context_content`。
- 不修改 `/api/version`，不增加 SDK 版本判断。
- 新 endpoint 是增量契约；旧 raw endpoint 和存量 SDK 可继续工作。

## 本 PR 不做什么

- 不优化 Server 的历史文件随机读取。
- 不分页 debug/share/export/分析页面。
- 不改底层 history schema、Socket.IO 事件或版本握手。
