# 子项 3（#3060）：内置 Web 会话运行时切到 AgentSession

跟踪：#3060（父项 #3057）。需求与验收表以 issue 正文为准；本文件记录落点、差集去向、状态归属、时序与退出清单。基线：main `b68cb92be`；#3059（清场与地基）并行开发，合并后本项在其上继续（task-store、runtime-store 与 ship-attack 消费方由 #3059 删除，不在本项迁移范围）。

## 1. 结果

- 内置 Web 与插件侧栏的会话实时状态、历史分页、定位、回放、队列、发送 / 停止 / 压缩全部由 `agent-client` 的 `SessionHub` / `AgentSession` 提供。
- `SessionHub` 是唯一监听会话 socket 事件的地方（`turn:*`、`chat:*`、`system:error`、`session:updated`、`session:rewind`、`task:*`、`workspace:files_changed`、`artifact:*`、`bg:*`、`replay:input_mismatch`、`system:notification`）。内置 Web 只订阅 `AgentSession` 的语义事件与 Hub 级事件。
- `event-bridge.ts` 只剩产品事件路由（屏幕帧、看板、群聊房间、`session:created`、`skills:changed`、ASR 等非会话事件）。
- `chat-store.ts` 删除；`session-store.ts` 只留纯 UI 状态（当前会话、用户选定的模式、回溯草稿）；会话列表与详情进 React Query。

## 2. 差集清单与去向

「差集」= 内置 Web 旧运行时有、`agent-client` 没有的行为。#3069–#3078、#3084、#3085 已补齐的不再列出。

| # | 行为（旧位置） | 去向 |
| --- | --- | --- |
| D1 | 工作流运行 `workflowRuns` 与 `workflow:*` 事件聚合（chat-store `applyWorkflowEvent`、event-bridge `applyWorkflowEvents`） | `SessionState.workflowRuns`，按触发它的工具调用 id 为键。运行中取实时事件；工具调用结束后一律取工具结果里 `[workflow]` 行重建的时间线（与历史同源），名称取工具参数。实时 = 历史。解析函数从 `WorkflowRunBlock` 移入 `agent-client` |
| D2 | 工作流步骤子回路（`rebuildAgentLoops` 的 workflow 分支，#3074） | `agent-client` `rebuildAgentLoops` 合成条目（`toolCallId = 回路名`，`workflowRunId`）。标题：`agent:start` 通知的描述 → 同一运行里第 n 个 agent 步骤的描述 → 「工作流步骤」。历史没有通知时按步骤顺序对上，修掉 #3074 |
| D3 | 原生运行时空 turn 抑制（event-bridge `turn:events` 分支） | `AgentSession`：会话详情给出 `runtime_type === "native"` 后，不写入空的流式 assistant 回合 |
| D4 | 原生运行时 `chat:end` 不回拉历史，只在投影里收尾（event-bridge `chat:end`） | `AgentSession._handleChatEnd`：原生会话把终态交给投影构建器收尾，其余会话照旧权威刷新 |
| D5 | 排队中断的 `chat:end`（`queued` + `cancelled_client_request_ids`）撤回乐观发言、忽略过期回滚 | `AgentSession._handleChatEnd` 接收完整载荷，按请求 id 撤回；在途请求不在取消列表里时忽略 |
| D6 | `workspace_changed` 带 `workspace_path` 时更新会话工作目录 | 语义事件 `workspaceChanged` 增加 `workspacePath` 字段（只增） |
| D7 | 投影副作用：预览面板、GIS、地图指令、Solution 创建器、宿主桥、浏览器 / 电脑镜像面板未读、窗口捕获、后台任务失效、计划实时揭示、OOM | 新语义事件 `turnUpdated { turn, source }`（实时 / 订阅回放 / 重连回放）交给宿主做自己的副作用；指令继续走 `command`（按 delivery id 去重）。OOM 已在 SDK |
| D8 | 经验引用在完成投影与历史缺字段时保留（`preserveLocalTurnMetadata`） | `agent-client` `upsertTurn` / `withTurns` 同样保留 `memory_refs` |
| D9 | 精简模式不订阅 token 事件（`internal_stream_tokens`，回复结束后才切换） | `SessionHub.setStreamTokens(enabled)`：订阅时带上；变化时空闲会话立即重订阅，运行中的等 `chatEnd` |
| D10 | 切走的会话降为状态订阅（`mode: "status"`），以及 `attachSession` | `SessionHub.watchStatus(id)`：引用计数的状态订阅，重连用 `session:subscribe_batch` 一次补齐。Hub 级事件（D11）对这些会话同样生效 |
| D11 | 任意会话的 `chat:start` / `chat:end` / `system:error` / `session:updated` 更新列表状态、发任务通知 | Hub 级事件 `hub.on("runStarted" / "runEnded" / "runError" / "sessionUpdated")`，不论该会话有没有 `AgentSession` 都会触发；内置 Web 据此写 React Query 缓存与通知 |
| D12 | 启动连接门控（身份确认前不连） | `SessionHub.holdConnection()` / `releaseConnection()`；Hub 的 `ensureConnected` 在扣住期间只登记需求 |
| D13 | `reasoning_level` 发送参数 | `SendOptions.reasoningLevel` |
| D14 | 进入会话时拉历史指令（`GET /turns/commands`） | 内置 Web 从未恢复历史指令，`hub.configure({ restoreHistoricalCommands: false })` 关掉，避免多一次请求 |
| D15 | 会话详情与列表共用一次请求 | `hub.configure({ fetchSessionInfo })`：内置 Web 注入走 React Query `sessions.detail(id)` 的取数，bootstrap 与页面共用一份缓存与在途请求 |
| D16 | 历史窗口提交次数、外部改写次数（`historyWindowRevision` / `historyRewriteRevision`，导航目录据此作废） | `SessionState.historyRevision` / `timelineRevision`：权威窗口提交时、rewind / 409 修复时各自递增 |
| D17 | 规划模式打开右侧「态势」面板（chat-store `applyPlanningSideEffects`） | 内置 Web 会话副作用：当前会话的 `mode` 变成 `planning` 时打开一次（旧实现每次 turn 更新都强制切页签，改为只在变化时） |
| D18 | `replay:input_mismatch` 弹确认框 | 内置 Web 在会话副作用里注册 `replayMismatch` 处理器（SDK `emitFirst` 已保证只有一个入口作答） |
| D19 | 历史附带任务（`GET /tasks`） | #3059 已删除（task-store 无读者） |

以下成对逻辑以 SDK 版为准，删 Web 版：`sessionStatusFromChatEnd` / `extractTerminalChatEndStatus`、补丁合批、`ensureJoined`、`ensureIdleBeforeSend`、队列 ack 超时与重试、OOM 判定、乐观发言对账、定位 / 翻页 / 权威刷新。

兜底与默认值：D1 在工具结果没有 `[workflow]` 行时时间线为空（与历史一致）；D2 的标题回退顺序只在两侧都缺描述时回到「工作流步骤」；D3 在详情未返回前不抑制（首轮之前详情早已返回，冷启动回放运行中原生会话时可能短暂多一个占位）。以上都不改变 I3 的比对语义。

## 3. 状态归属

| 状态 | 归属 | 读取方式 |
| --- | --- | --- |
| turns、messages、isStreaming、status、mode（服务端）、errorMessage、askAnswers、agentLoops、workflowRuns、activeCompaction、replay、queue、viewerRole、nextBefore、loadingOlder、historyRevision、timelineRevision | `AgentSession`（`SessionState`） | `useAgentSession(id)`（持有）/ `useSessionState(id, selector)`（只读） |
| 连接状态 | `SessionHub` | 产品事件路由镜像到 `connection-store`（横幅需要的「是否连上过」「断开时间」是 UI 派生值） |
| 会话列表（侧栏分页、移动抽屉、分组） | React Query 已有分页查询 | Hub 级事件与 `session:created.session` 直接写缓存，不回拉 |
| 会话详情 | React Query `sessions.detail(id)` | `useSessionDetail(id)`；Hub 级事件写缓存；bootstrap 复用同一次请求 |
| 当前会话、用户选定的下一条消息模式、回溯草稿 | `session-store`（zustand，纯 UI） | 选定模式与服务端模式按「后写者生效」合成，见 §5 |
| 计划实时揭示计数、会话是否刚创建、bootstrap 进度 | 内置 Web 运行时登记表 | `usePlanRevealRevision(id)`、`useSessionBootstrap(id)` |
| 面板开合、草稿、渲染模式 | `ui-store` / `ui-bridge-store` / `render-mode-store`（不变） | — |

`session-store` 退出的字段：`sessions`、`loading`、`errorMessages`、`history*`、`_freshSessions` 及 `fetchAllSessions`、`createSession`、`registerCreatedSession`、`upsertSession`、`patchSession`、`updateSessionStatus`、`updateSessionIntent`、`pinSession`、`deleteSession`、`toggleSharing`、`refreshSessionHistory`、`reloadSessionHistory`、`loadOlderHistory`、`locateHistoryWindow`、`cancelPendingLocate`。其中会话缓存类动作搬到 `runtime/session-cache.ts`（写 React Query），运行时类动作由 `AgentSession` 方法替代。

## 4. 目录与接口

```
web/packages/agent-client/src/session/
  state.ts        + workflowRuns / 工作流子回路 / memory_refs 保留 / historyRevision / timelineRevision
  workflow.ts     新增：[workflow] 行解析、实时事件聚合（从 WorkflowRunBlock / chat-store 移入）
  agent-session.ts + D3–D6、D13、turnUpdated、workflow 事件、完整 chat:end 载荷
  hub.ts          + configure / setStreamTokens / watchStatus / hold/releaseConnection / Hub 级事件
web/apps/web/src/agent/runtime/
  session-registry.ts  持有与保留（最近 3 个会话不释放，切回不重拉历史）、bootstrap 进度、刚创建标记
  use-agent-session.ts useAgentSession / useSessionState / getAgentSession
  session-effects.ts   每个 AgentSession 一次：语义事件 → Query 失效、预览面板、GIS、宿主桥、计划揭示
  session-cache.ts     sessions.detail(id) 与列表缓存的读写、删除 / 置顶 / 分享等动作
web/apps/web/src/agent/sockets/event-bridge.ts  产品事件路由（非会话事件 + Hub 级事件 + 连接镜像）
```

`useAgentSession(sessionId | null)` 返回 `{ session, state, bootstrapping, error }`，挂载期间持有会话、卸载延迟释放；`useSessionState(sessionId, selector)` 不持有，只读已存在实例（selector 返回稳定引用，避免每个 token 触发重渲染）。组件内的发送 / 停止 / 压缩 / 队列 / 定位 / 翻页直接调 `session` 方法，不再经过全局单例。

queryKey：本项新增的 key 先集中在 `runtime/session-cache.ts`，#3059 合并后迁入 `lib/query-keys.ts` 的 `queryKeys.sessions`。

## 5. 时序

- **进入会话**：路由把 `activeSessionId` 设为目标 → `useAgentSession` 持有 → Hub `connect`：`setup` 同步登记实例并装会话副作用 → 历史首屏 → 订阅（回放缓冲）→ 详情（共用 `sessions.detail`）+ 队列。登记表在 `setup` 时就有实例，`bootstrapping` 期间界面显示加载态（刚创建的会话不显示）。
- **切换会话**：旧会话留在保留区（最多 3 个，超出按最近使用淘汰，淘汰才退订），继续收完整事件；切回时直接读现有状态，不重拉历史。保留区外的会话若需状态（看板卡片、分组侧栏）用 `watchStatus`。
- **断线重连**：Hub 负责每个持有会话的重订阅与补数（`_rejoinAfterReconnect` + 队列快照）和状态订阅的批量恢复；产品事件路由只恢复看板 / 群聊房间，并失效列表缓存。
- **发送**：`session.send(content, { mode, askUserAnswer, model, thinkingOverride, reasoningLevel, kbIds, queueWhenRunning })`；等待回答时的自由输入仍按旧规则合成 `askUserAnswer`（`buildPendingAskUserAnswer` 改读 `SessionState`）。乐观发言与对账以 SDK 为准。
- **模式**：服务端模式来自 `SessionState.mode`；用户切换写 `session-store` 的覆盖值；服务端模式变化时清掉覆盖。有效模式 = 覆盖值 ?? 服务端模式 ?? `executing`，与旧 `modes` 的「后写者生效」一致。
- **停止 / 压缩 / 回放控制 / rewind**：`session.stop()` / `compact()` / `setReplaySpeed()` / `exitReplay()`；rewind 由服务端 `session:rewind` 驱动，SDK 作废时间线、重拉窗口并递增 `timelineRevision`。
- **身份切换**：登出 / 换身份时 `hub.disposeAll()`，登记表与保留区清空，会话缓存按身份清理（沿用 `auth-query-cache`）。
- **组件卸载与加载竞态**：`useAgentSession` 以实例为单位订阅；目标 id 变化时旧实例的状态不会写回新视图（登记表按 id 取实例）。

## 6. 消费方迁移分组（按 commit）

1. SDK：D1–D16 与测试；一致性夹具补多页历史样本与「加载更早一页」操作（切换前，两侧都验证）。
2. 运行时层：`runtime/` 四个模块、`event-bridge.ts` 瘦身为产品事件路由、`bootstrap.ts`、`main.tsx`、`connection-store` 镜像、任务通知。
3. 聊天主链路：`ChatView`、`use-chat`（删除）、`MessageList` / `LiteMessageList` / `DeveloperMessageList`、`AssistantTurnBlock`、`AgentLoopBlock`、`WorkflowRunBlock`、`ToolCallBlock`、`CompactionCard`、`CurrentPlanPanel`、`ChatInput`、`SessionReplayBar`、`SessionStatsSlot`、`BackgroundTasksPill`、`UserMessageBubble`、`FileCompletionMenu`、`ResourceIframe` 及 `use-resource-iframe-bridge`。
4. 外壳与路由：`ChatRouteBridge`、`AppShell`、`CenterPanel`、`RightPanel`、`GlobalHeader`、`UnifiedHeader`、`UnifiedSidebar`、`SessionTitleBar`、`SessionGroupBreadcrumb`、`MobileChatPage`、`MobileSessionDrawer`、`MobileHomePage`、`MobileFilePreview`、`HomePage`、`App.tsx`、`use-create-session`、`use-open-session-file-query`、`SessionSettingsMenu`、预览组件、`FileTree`、`WorkspaceFilesPanel`、`BrowserMirror`、`SessionBranchesDialog`、`SkillRewindPicker`。
5. 业务页面：看板（`AgentBoardProjectPage`、`AgentBoardPanel`、`FactoryWorkspaceSidebar`、`StudioFactorySidebar`）、Studio / 技能 / Solution（`AppDevPage`、`AppDevPreviewPanel`、`AppDevDraftLayout`、`SkillsPage`、`SkillCreatorPage`、`SkillCreatorPanel`、`SkillTestPage/Panel`、`SolutionGenerate*`、`SolutionsPage`、`SolutionShell`、`DynamicSolutionLayout`、`SolutionApp*`）、其余页面（`ChatGroupPage`、`EliteDesignStudioPage`、`GisPage`、`EmbedView`、`SharePage`、`ChatDevPage`、`FloatingAgentChat`、`PhaseProgressPanel`、`mock-event-player`）。
6. 插件侧栏 `SidePanelApp.tsx`；删除 `chat-store`、`session-store` 运行时部分、`use-chat.ts`、`use-session-replay.ts` 的 store 依赖、`use-session.ts`、重复 schema；一致性夹具内置 Web 一侧改为 AgentSession + 渲染计划。

## 7. 退出清单

- `event-bridge.ts` 不再 `.on` 任何 Hub 已监听的事件（验收用 grep）。
- 删除：`stores/chat-store.ts`、`hooks/use-chat.ts`、`hooks/use-session.ts`、`hooks/use-session-history.ts`、`session-store` 的会话列表 / 历史窗口 / 定位 / 刷新、`sockets/socket-state.ts` 中的会话 API、`agent/schemas/` 与 SDK 重复的定义、旧运行时测试（`event-bridge.test.ts` 中会话部分、`session-store.test.ts`、`chat-store.*.test.ts`；仍有意义的用例移到 `agent-client` 测试）。
- 删除「必须与另一侧同步」类注释（chat-store / agent-client 物化函数、`sessionStatusFromChatEnd` 等）。
- 夹具内置 Web 一侧：删除 `AgentSocket` 适配器与两侧对照，改为 AgentSession + 内置 Web 渲染计划；`KNOWN_DEFECTS` 里 #3074 与 `WORKFLOW_RUNS_LIVE_ONLY` 随修复删除，用例语义不放宽。

## 8. 验收

- I3：`agent-client` 与内置 Web 两份一致性测试全绿，含新增多页历史样本（四条路径 + 运行中 + 纯流式，加载更早一页后不丢、不重、不乱序、游标正确）与 `workflowRuns`。
- I5：`rg "\.on\(\"(turn|chat|system|session:updated|session:rewind|task|workspace:files_changed|artifact|bg|replay)" web/apps/web/src` 无命中。
- I1：`pnpm --filter @agent/e2e-sdk test` 原样通过；插件 `pnpm --filter @blade/browser-extension build` 通过。
- I4 / I6：box 生产构建截图对比与请求基线 S1–S3，请求数不上升，会话相关请求下降。
- 真实后端走查：停止、压缩、rewind、回放、断网 30 秒恢复、两个会话并行、运行中切走再切回、插件侧栏对话、`/chat-dev`、`/plan-dev`、`/debug/:sid`。

未验证组合（实现后在 PR 里更新）：保留区淘汰与运行中会话同时发生；同一会话在两个标签页同时回放控制。

## 9. 实现中的取舍（与旧行为的差异）

- 会话状态事件（运行开始 / 结束 / 出错、`session:updated`）只就地改写详情与列表缓存，`updated_at` 取本地时间，不再为「校准服务端时间」每次回拉一次详情（旧实现每个终态、每次改名都多一次 `GET /api/sessions/:id`）。`updated_at` 只用于侧栏按日分组，本地时间足够；列表页请求晚于事件返回时仍以事件为准（按事件先后，不比较时间）。绑定技能（`bound_skill_id` 变化）仍失效一次详情，因为 `primary_skill_snapshot` 不在事件里。
- `session:created` 带会话对象时直接插进已加载的列表首页（模板前缀、分组能判定时），判定不了才失效；首次连接 / 重连只刷新连接前已取完的列表，不打断在途请求。
- 没有全量会话列表后，「删除当前会话后切到下一个」改为从页面已加载的列表里挑，挑不到就清空当前会话。
- 精简模式的 token 订阅、状态订阅、连接门控、历史指令开关都是 Hub 的能力，内置 Web 只做配置。
- 插件侧栏的第一条消息仍经后台脚本发送（带浏览器安全上下文与控制权检查），不再在本地预先写乐观发言与流式标记，发言由服务端事件回显；失败时只显示提示条。
- 分享页、`/chat-dev` 用 `AgentSession.fromTurns` 登记静态会话，不连 socket、不请求详情。
- 动态 Solution 布局经 `__BLADE_LAYOUT_SHARED__.AgentKitReact` 拿到的 `@/agent` 不再导出 `useChatStore`、`useSessionStore().sessions`；内置布局都不使用，外部发布的布局若用了会失效（兼容与否需用户确认，本项不加兼容层）。
