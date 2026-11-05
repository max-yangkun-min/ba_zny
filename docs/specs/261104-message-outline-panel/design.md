# 设计文档：消息脉络侧栏（长会话导航）

> 现状研究结论见文末「现状与缺口」；本文档以「每轮小结 + 轮次边界 + 点击定位」为目标，
> 复用已有的 turn-index / TurnNavRail / useTurnNavigation / RightPanel 基础设施。

## 需求

### 需求 1 - 消息脉络入口

**用户故事：** 作为长会话的聊天用户，我想要在输入框的「+」菜单里点一下「消息脉络」，
以便随时打开一个能看到会话结构的侧栏。

**验收标准：**

1. 当用户在 chat 输入框点击「+」按钮时，菜单里应出现「消息脉络」一项（放在「创建后台任务」附近）。
2. 当用户点击「消息脉络」时，右侧 Panel 应打开并切到「脉络」页签。
3. 当右侧 Panel 尚未展开时，点击「消息脉络」应能展开右侧并落在脉络页签。

### 需求 2 - 脉络内容：每轮小结与轮次边界

**用户故事：** 作为长会话的聊天用户，我想要在脉络里看到每一轮的小结和这一轮消息的起止位置，
以便快速回顾整个会话都聊了什么、找到想回看的某一段。

**验收标准：**

1. 当脉络面板打开时，应按时间顺序列出会话的每一「轮」（用户发言 + 助手回复 + 小结为一个单位）。
2. 当某一轮产生了「本轮小结」（post_chat_followup.recaption）时，脉络条目应展示这条小结文字。
3. 当某一轮没有小结（recaption 为空）时，脉络条目应降级展示该轮用户发言的截断文本，不得留空。
4. 脉络条目应能区分并直观呈现「这一轮从哪条消息开始、到哪条消息结束」。
5. 当某一轮有交付产物（final_artifacts 非空）时，脉络条目应以指示标记提示「有交付物」，不展开卡片详情。
6. 当用户连续发言、中间无助手回复时（排队/多连发），该条发言仍应作为独立条目列出（降级显示 preview）。

### 需求 3 - 点击定位

**用户故事：** 作为长会话的聊天用户，我想要点击脉络里的某一轮，以便消息列表立刻滚动到那一轮的位置。

**验收标准：**

1. 当用户点击脉络里的某一轮时，消息列表应定位到该轮（平滑滚动 + 高亮该条消息）。
2. 当目标轮在当前已加载窗口内时，应直接滚动定位，不发起额外请求。
3. 当目标轮不在当前窗口内（长会话上翻）时，应复用已有的 `locateEntry` 机制加载「目标到最新」窗口后定位。
4. 当用户点击脉络里的某一轮时，应定位到该轮「用户发言起点」（turn 起始），用户沿下可见完整回复与小结。
5. 定位失败时应给出可重试的提示，且不改变当前滚动位置（与现有 TurnNavRail 行为一致）。

## 已确认决策

1. **「一轮」边界**：以「用户发言 →（可选）紧随其后的 assistant 回复」为一轮。中间无 assistant 回复的用户连续发言（排队、多连发）仍列为独立条目：`recaption` 置空，标题降级为 `preview` 截断。
2. **点击定位锚点**：统一定位到该轮「用户发言起点」（turn 起始，`entry_id`）。
3. **成果产物**：脉络卡片上直接复用对话流同款的 `FinalArtifactCards` 渲染 `artifacts`，不另写一套——它自带**预览**（`host.openWorkspaceFile` 打开右侧面板）和**下载**（`DeliveryCard`）。

## 架构概览

```mermaid
flowchart LR
  subgraph py[Python / Go 服务端]
    IDX["GET /turn-index<br/>扩展为按轮返回 recaption"]
    PROJ[ProjectionBuilder<br/>TurnProjection.post_chat_followup]
  end
  subgraph sdk[agent-client]
    REST["getSessionTurnIndex"]
    SESS["AgentSession.loadTurnIndex<br/>AgentSession.locateEntry"]
  end
  subgraph react[agent-react]
    HOOK["useTurnNavigation<br/>扩展为按轮目录 + recaption"]
  end
  subgraph web[内置 Web]
    CM["ChatInput + 菜单<br/>onCommand('open_message_outline')"]
    RP["RightPanel<br/>新增 outline 页签"]
    OUTLINE["MessageOutlinePanel<br/>脉络条目列表"]
    ML["MessageList<br/>滚动 + 高亮定位"]
  end
  IDX --> PROJ
  IDX --> REST --> HOOK
  SESS --> HOOK
  CM -->|"blade:session-action"| RP
  RP --> OUTLINE --> HOOK
  HOOK --> ML
```

## 数据契约：turn-index 扩展

现有 `GET /api/sessions/{session_id}/turn-index` 返回：

```json
{ "session_id": "...", "items": [{ "entry_id": "...", "preview": "用户发言文本", "created_at": "..." }] }
```

缺口：`preview` 是用户发言的原文截断，不是「本轮小结」；且目录以「用户发言」为单位，不含 assistant 回复，无法体现「轮」的边界和 recaption。

**方案：为每个目录条目增加 recaption 与边界，但保持向后兼容（只加字段，不改现有字段语义）。**

新增字段（可选，缺省为空）：

```json
{
  "entry_id": "段起点（段内第一条用户发言的 turn_id），点击定位到这里",
  "preview": "段起点那条用户发言的截断（小结缺失时的降级标题）",
  "recaption": "这一段的小结（来自段尾那个带 post_chat_followup 的 assistant）",
  "artifacts": [
    { "kind": "file", "target": "goldbach.html", "label": "哥德巴赫猜想科普页面" }
  ],
  "created_at": "段起点时间",
  "entries": [
    { "entry_id": "...", "preview": "这次用户发言的截断", "created_at": "..." }
  ]
}
```

### 分段（聚合）规则

会话按「小结」切段，而不是一次用户发言一条：

- 每段从上一个有小结的回合之后开始，到下一个带小结的回合结束。
- **没小结的轮并入它后面那个小结的段**（方案甲），不单独成条。
- 会话末尾还没等到小结的尾巴单独成段（无小结）。
- 「有 followup」就算一个分段边界，即便 recaption 为空（说明那次 run 已收尾），该段显示「本轮没有小结」。
- `entries` 是该段内**每一次**用户发言，脉络展开后逐条列出、可单独点击定位。

> 轮次边界不靠额外字段表达：每段的起点就是它自己的 `entry_id`，终点是下一段的 `entry_id`，前端按目录顺序即可画出起止。因此不需要 `assistant_entry_id`。

服务端改动点（`ba/internal/server/turn_index.go`）：

- `navigableTurnItems` 当前只遍历 `role == "user"` 的轮。需要为每个用户发言条目，找到其在 root 循环里紧随其后对应的 assistant 轮，取其 `PostChatFollowup`。
- `projections.TurnProjection` 已带 `PostChatFollowup *PostChatFollowup`（`ba/internal/host/projections/types.go`），recaption 可直接取 `turn.PostChatFollowup.Recaption`；`artifacts` 直接透出 `turn.PostChatFollowup.FinalArtifacts`（脉络卡片上列出产物）。
- 关联关系：用户发言的 `turn_id` 之后、下一个用户发言之前的**带 `PostChatFollowup` 的那一条** root assistant 轮，即为该轮小结。不能只取第一个 assistant：一个长 run 里中间会有多个 assistant 轮（工具调用中转），`post_chat_followup` 挂在**本轮最后一个** assistant 上（run 完成时生成）。连续发言、中间无助手时 recaption / artifacts 置空（不误挂后一轮的小结）。
- 新字段一律用指针 + `omitempty`：recaption 为空白或该轮无 followup 时不输出字段；`artifacts` 为空时不输出。保持 `preview` 语义不变。

前端类型（`web/packages/agent-client/src/resources/sessions.ts` 的 `SessionTurnIndexItem`）新增同名字段：

```ts
export interface SessionTurnIndexItem {
  entryId: string
  preview: string
  recaption?: string
  artifacts?: TurnNavArtifact[]
  createdAt: string | null
}
```

## 投影层的前置修复（实现中发现）

实现时发现一个既有 bug，必须先修，否则脉络永远拿不到 `recaption`：

`HistoryReducer` 处理 `post_chat_followup` annotation 时原本只看 `r.latestRootMessage`（当前最后一条 root assistant），并且用 `latest.TurnID != data["assistant_entry_id"]` 做防呆。

问题：`buildTurnsFromEntries` 是**一次性把所有 entries + annotations 一起**塞进 reducer 的。批量重建时所有 entries 先处理完，`latestRootMessage` 已指向**整个会话最后一条 assistant**，导致：

- 只有恰好是最后一条 assistant 的那条 followup 能匹配上；
- 前面各轮的小结全部被静默丢弃。

实测：`2026-1105-0137-8jff2l2g` 会话里有 2 条 followup，批量重建后只剩最后 1 条。

修复：改成按 `assistant_entry_id` 通过 `r.aliases` 精确定位到对应 turn，与 reducer 里其他 annotation（`turn_timing` 等）的做法一致。回归测试 `TestHistoryReducerKeepsEveryFollowupOnBatchRebuild` 锁住这个场景。

## 前端方案

### 1. 入口：ChatInput「+」菜单

复用 `ChatInput` 现有的 action menu（`PopoverPrimitive`，「+」按钮）。在「创建后台任务」附近新增一项：

```tsx
{onCommand && !lite ? (
  <button onClick={() => { setActionMenuOpen(false); void onCommand("open_message_outline") }}>
    <ListTree size={14} /> 消息脉络
  </button>
) : null}
```

- `ChatInput` 已用 `onCommand` 分发命令，`CenterPanel` 的 `onCommand` 会把未知命令转成 `window.dispatchEvent(new CustomEvent("blade:session-action", { detail: { commandId, sessionId } }))`。
- 因此「消息脉络」无需新增一条特殊通道，直接作为 `create_board_task` 同级的 command 分发即可。
- 显示条件：`activeSessionId` 存在即可（有会话才有脉络），`lite` 模式不显示（与「创建后台任务」一致）。

### 2. 右侧 Panel 接入

新增一个页签 id `outline`：

- 在 `web/apps/web/src/agent/stores/ui-store.ts` 的 `ActiveRightTab` 联合类型加入 `"outline"`。
- 在 `RightPanel.tsx` 的 `tabs` 构造里（`activeSessionId` 存在时）加入 `["outline", "脉络"]`，并在 `effectiveTab === "outline"` 时渲染 `<MessageOutlinePanel sessionId={activeSessionId} />`。
- plain chat 模式（`isPlainChat`）走的是 `FileAreaTabBar`，需要在 `FileAreaTab` 联合类型、`TAB_META`、`buildPlainFileAreaTabs` / `resolveActivePlainFileAreaTab` 里补 `outline`。
- 打开逻辑：用户点「消息脉络」→ `CenterPanel.onCommand` 直接处理（不经过 `blade:session-action`）：`setRightPanelCollapsed(false)` + `setActiveRightTab("outline", sessionId)`。

需要说明：`create_board_task` 走的是弹 `AgentBoardPanel`（内嵌 dialog），而「消息脉络」要的是**右侧页签**，所以不照抄 `SessionTaskCreateHost`，而是走 `setActiveRightTab("outline")`。参考「事件 bridge 检测到 agent 操作浏览器 → setActiveRightTab('browser')」这个已有先例（`session-effects.ts:421` 与 `sandbox-browser-link.ts:12`）。

### 3. 脉络面板组件 `MessageOutlinePanel`

位置：`web/apps/web/src/components/layout/MessageOutlinePanel.tsx`（内置 Web 专属，因为数据源是内置 Web 的 store）。

职责：

- 用 `useTurnNavigation` 的 `items`（目录）作为数据源；`TurnNavItem` 已扩展携带 `recaption` / `artifacts` / `entries`（见下）。
- 由于 turn-index 接口扩展后，`loadTurnIndex` 返回的 `SessionTurnIndexItem` 已含 recaption，`use-turn-navigation.ts` 里 `items.map` 处透传到 navItems，agent-react 的 SDK 宿主也能拿到同一份数据，符合「聊天能力先进 SDK」的约定。

- 条目渲染：每个条目显示
  - 小节标题（recaption 优先，缺省用 preview 截断）
  - 「第 N 轮」序号
  - 产物：直接复用 `FinalArtifactCards`（对话流「本轮小结」卡片的产物组件），自带预览与下载，不在脉络里重写一套卡片。

- 点击某轮：定位不在这里做，而是通过 `turnLocateChannel` 发一条信令（模块级 store + `useSyncExternalStore`，composer-channels 同款），由消息列表（MessageList）里那一份完整的 `useTurnNavigation.selectEntry` 执行。

- 为什么不用脉络面板自己的 `selectEntry`：定位到窗口外的历史发言需要 MessageList 内部的虚拟列表状态（`isEntryLoaded` / `revealEntry` / 滚动容器），脉络面板拿不到这些——消息是异步分页获取的，目标在窗口外未加载时，必须靠 `locateEntry` 拉「目标到最新」窗口 + `virtualizer.scrollToIndex` 把目标挂出来。脉络面板里 `document.querySelector` 这类全局 DOM 查找覆盖不了虚拟列表的未挂载行。

- 活跃态高亮：脉络面板自维护 `selectedEntryId`（点击即高亮，会话切换清空）；MessageList 侧的 `activeNavEntryId` 无法回传，两者不跨组件同步（已知限制，见下）。

**已知限制**：脉络面板与 MessageList 各自独立调用 `useTurnNavigation`（两个实例），目录会各加载一次（轻微浪费，不影响正确性）。定位信令解决了「窗口外未加载」的正确性，但高亮态（脉络面板的 `selectedEntryId` 与 MessageList 的 `activeNavEntryId`）不跨组件同步。后续若需严格同步，可将 `useTurnNavigation` 结果提升到共享层。

### 4. use-turn-navigation 扩展（agent-react）

`web/packages/agent-react/src/hooks/use-turn-navigation.ts`：

- `TurnNavItem` 增加可选 `recaption?: string`、`artifacts?: TurnNavArtifact[]`、`entries?: TurnNavEntry[]`。
- `loadTurnIndex` 的映射处透传这些字段。
- `turnNavItemsFromMessages`（分享页兜底）不产生 recaption / artifacts / entries（分享页没有 followup 数据），`recaption` 留空、面板降级到 preview。

其余逻辑（定位、高亮、取消在途、session 切换作废）不变。

### 5. 消息边界与「每轮起止」

消息列表本身（`MessageList.tsx` / `LiteMessageList.tsx`）已按 `turn_id` 渲染每条消息，且 `PostChatFollowupBlock` 挂在 assistant 消息尾部。脉络面板侧的「边界」通过以下方式表达，**不改动消息列表本体**：

- 起点：该轮用户发言 `entry_id`（turn_id）。
- 终点：下一条脉络条目的 `entry_id`（本轮结束于下一轮开始之前）。
- 脉络条目之间用序号区分轮次；点击任一轮定位到它的用户发言（起点），用户沿此往下即见该轮完整回复与小结卡片。

（注：如果要让消息列表里「每轮开头结尾」有更醒目的分隔标记，是额外的增强，不在本文档范围内——先在脉络面板里做出来，验证需求是否满足。）

## 测试策略

- Go：`ba/internal/server/turn_index_test.go` 增加 recaption / artifacts 的断言，覆盖「用户连续发言中间轮 recaption 置空」「助手在用户之前不误挂」的边界。
- TS（agent-client）：`SessionTurnIndexItem` 新增字段的解析测试。
- TS（agent-react）：`use-turn-navigation` 对 recaption 透传的测试；`turnNavItemsFromMessages` 兜底不产生 recaption。
- 内置 Web：`MessageOutlinePanel` 的渲染测试（recaption 缺失降级、点击触发 selectEntry）；`RightPanel` 新增 outline 页签测试。
- e2e：从 + 菜单打开脉络 → 点击早轮 → 长会话上翻定位成功 → 高亮那条消息。

## 非目标（本 PR 不做）

- 不在消息列表正文内新增「每轮起止」分隔线（先靠脉络面板验证）。
- 不改动现有 `preview` 字段语义（只新增 recaption / artifacts / entries 字段）。
- 不在 SDK 分享页（无 followup 数据）强行造 recaption。
- 不在脉络里重写成套的产物卡片：直接复用 `FinalArtifactCards`，预览/下载行为与对话流完全一致。
- 不做脉络内搜索 / 过滤。

## 现状与缺口（研究结论）

| 事项 | 现状 | 缺口 |
| --- | --- | --- |
| 每轮小结数据 | `TurnProjection.post_chat_followup.recaption` 已有，随历史持久化（`post_chat_followup` annotation）并按轮挂到 assistant 消息 | turn-index 目录接口未透出 recaption |
| 目录接口 | `GET /turn-index` 以「用户发言」为单位，`preview` = 用户消息文本 | 无 recaption、无 assistant 边界 |
| 回合导航 | `TurnNavRail`（悬停轨道）+ `useTurnNavigation`（跨页定位/高亮/滚动/失败重试）已实现 | 只以「用户发言」为单位、标题是用户文本，非右侧面板，不显示 recaption |
| 入口 | `ChatInput` + 菜单 → `onCommand` → `blade:session-action` 事件分发 | 缺「消息脉络」一项 |
| 右侧 Panel | `RightPanel` 有 `extraTabs` + `setActiveRightTab` 切 tab 机制，`ActiveRightTab` 联类型可扩展 | 缺 outline 页签 |

## 关键实现文件清单

- `ba/internal/server/turn_index.go` — 目录接口扩展 recaption / artifacts / entries，并按小结分段
- `ba/internal/server/turn_index_test.go` — 测试
- `web/packages/agent-client/src/resources/sessions.ts` — `SessionTurnIndexItem` 类型
- `web/packages/agent-react/src/hooks/use-turn-navigation.ts` — `TurnNavItem` 扩展 + 透传
- `web/packages/agent-react/src/rich-input/ChatInput.tsx` — + 菜单入口
- `web/apps/web/src/components/layout/CenterPanel.tsx` — onCommand 分发（可能无需改，走 blade:session-action）
- `web/apps/web/src/agent/stores/ui-store.ts` — `ActiveRightTab` 加 `"outline"`
- `web/apps/web/src/components/layout/RightPanel.tsx` — outline 页签 + 渲染
- `web/apps/web/src/components/layout/right-panel/tab-resolution.ts` — plain chat 的 outline tab
- `web/apps/web/src/components/layout/FileAreaTabBar.tsx` — `FileAreaTab` + `TAB_META`
- `web/apps/web/src/components/layout/MessageOutlinePanel.tsx`（新增）— 脉络面板组件
- 宿主侧：监听 `blade:session-action` 打开 outline 页签（可放 AppShell 或专门 host）
