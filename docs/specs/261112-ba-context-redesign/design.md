# BA Context 重构设计说明（#4436）

## 1. 架构概览

本次重构在单 PR 内贯通 SDK、Go 网关/runner、Python 提示词/会话构建、Web 调试页与 Personal Agent（PA），保持三平面 Context Contributor 模型与双层（Fast + Slow）压缩架构不变，收敛生命周期语义、渲染格式、切点基线与外部输入边界。

```mermaid
flowchart LR
  subgraph Planes["三平面输入与 Context 来源"]
    UI["UI 宿主 / 扩展\n冻结 receivedAt+timeZone\n@blade-hq/agent-context"]
    BE["后端内置\nPromptRegistry + Go serverapi\n按生效能力精准门控"]
    SDK["第三方 SDK / PA\ncontextAttachments + external_event\n可选 inputKind/receivedAt/timeZone"]
  end

  subgraph GoRunner["Go Runner & Session Store"]
    Admit["run_admitted / command.go\n写入原始 Entry + full_content/revision"]
    Fold["FoldCompactionEntries + Fast Archive\n切点确定性基线 + 依赖链闭包折叠"]
    Proj["context/project.go + model_history.go\n<context_snapshot>/<context_change>\n内联 RFC3339 时间戳 + XML 转义信封"]
  end

  subgraph PyHost["Python Host 对齐"]
    PyCtx["sessions/context.py + context_projector.py\n与 Go 同义压缩折叠及混合投影"]
  end

  Planes --> Admit --> Fold --> Proj
  Admit -. 共享 session.jsonl .-> PyCtx
```

## 2. 核心设计决策与不变量映射

### 2.1 最早接收时间冻结与零破坏 SDK 扩展（C5）
- **线协议向后兼容**：`ba/internal/server/chat_queue_options.go` 与 Python `PreparedSendOptions` 对未知字段采用严格校验（`DisallowUnknownFields` / `extra="forbid"`）。因此 SDK（`@blade-hq/agent-client`、`agent-kit-python`）新增可选 `inputKind`、`receivedAt`、`timeZone` 时，**仅在调用方显式传入时才序列化对应线字段**，保证旧测试与对接旧 Server 的 SDK 线负载零变化；内置 Web、扩展与 PA 显式传入冻结的接收时间与时区。
- **队列可编辑性保持**：`chatqueue.Store.Enqueue` 将 `options != nil` 视为不可编辑的 `prepared_chat_requests`。普通 `chat:send` 繁忙入队继续保持 `options == nil`，将其冻结接收时间存入 `.resource-meta/<sid>/input-meta`（随取消/完成清理），派发时缺失则回退至队列入库时间 `item.CreatedAt`。
- **统一模型消息投影**：`Entry.Extra` 持久化 `received_at`、`time_zone`、`input_kind`，`Entry.Message["content"]` 保持纯净供 UI 历史归约消费。`model_history.go` 提供统一的模型消息格式化入口（同时供历史加载与 `drainInputs` steer 内存消息调用），内置 `_ "time/tzdata"`，多模态消息前置独立 `text` part 并重算 `_image_part_indices`；工具观察图片由 `placeToolImages` 标注 `[工具观察图片]`。

### 2.2 三平面 Contributor 门控、防抖与有界增量投影（C1、C3）
- **门控关闭显式撤销**：当会话最终生效工具集不含 `Bash` 或 `lazy_tool_search`/`lazy_tool_run` 时，`platform.py`、`runtime.py`、`browser_capability.py`、`serverapi/capabilities.go` 等返回 `Absent`（而非直接省略），使存量会话已注入的旧状态在升级后首轮正式写入撤销记录，后续轮次不再注入。
- **目录防抖与去哈希外泄**：`lazytools/catalog.go` 仅在 `Source.version` 保留内部摘要，正文不再输出 `(sha256: ...)`；`sessionmcp/catalog_observer.go` 对缓存键剔除易变鉴权头并在 TTL 过期异步刷新期间保留最近已知摘要，消除冷未命中时的 `尚未确认` 假性翻转。
- **有界 `Snapshot + Change`**：持久层始终存 `data.full_content`、`revision`、`baseline_revision`、`action`。仅当 `update_format == "diff"`、多行文本、可见基线 `revision` 匹配、`len(change) < 0.75 * len(snapshot)` 且连续增量 `< 8` 时输出简洁 `<context_change key="..." title="...">`（`@@` 锚点 + 1–2 行上下文，无英文 `Refresh reason:` 头）；否则输出 `<context_snapshot key="..." title="...">`。显式 `remove` 产生持久 tombstone，不被 `Unavailable` 回退越过。

### 2.3 双层压缩：切点确定性基线与依赖链闭包折叠（C2、C4）
- **慢压缩切点基线（Go & Python 同义）**：`FoldCompactionEntries` 与 `_apply_compaction_folding` 不再保留 `[start_entry_id, end_entry_id]` 内的 `form == "diff"` 或 `forced_retry` 记录。压缩切点 `end_entry_id` 处，从原始分支 `<= end_entry_id` 归约所有未撤销活跃来源：具备 `data.full_content` 的来源合成确定性机器可读切点基线 Entry（稳定 ID `ctx:baseline:<compactionID>:<identity>`，保留原 `revision`、`full_content`、`order`、`update_format`，不落盘）；远古缺失 `full_content` 的来源保留其旧可见链以免丢失未重传 SDK 状态。随后按原时序拼接 `(end_entry_id, tip]`。`rehydrateAfterCompaction -> Project` 基于同一可见视图判断，不重复追加。
- **快压缩依赖链闭包**：`prepareFold` 在保护窗口外识别同一状态身份已完全被后续快照覆盖的完整依赖链闭包（旧 `snapshot` 及其后紧随的 `change` 全部在保护窗口外），将隐藏 ID 列表写入 `tool_result_archive` overlay，保证当场与重启恢复一致；超大工具结果与过期消息级大附件仅在 `Read` 工具启用时归档替换。
- **摘要归属与完整预算**：全部慢压缩摘要提示词要求保留“主人本人要求 vs 外部事件/协作者请求”的来源归属；压缩后预算按完整 provider 请求口径核算。

### 2.4 外部事件 XML 转义信封与 PA 适配（C6）
- **结构化转义与轻量护栏**：`attachments.go` 对结构化外部事件与外部上下文执行完整 XML 文本与属性转义，生成 `<external_event ...>` / `<external_context ...>`，避免二次 JSON 转义与标签逃逸；`platform.py` 注入平实的 `<datetime>` 与 `<source_provenance>` 说明，与 #4336 权威安全门禁严格正交。
- **PA 清理与瘦身**：`context-summary.ts` 复用 `pa:whiteboard` 退役模式显式 `remove` 退役 `pa:input-time`，`engine.ts`/`questions.ts`/`delegation.ts` 透传冻结接收时间；`push-delivery.ts` 改为结构化外部事件投递并移除“其余不通知、也不回复”；`push.ts` 缺省 `chat_type` 改为 `'unknown'`；`tools.ts` 瘦身任务委派回执，完整保留 `id`、`generation`、`goalId`、`requesterConversationId` 等 #4132 I1–I5 归属字段。
