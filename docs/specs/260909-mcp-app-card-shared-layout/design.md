# MCP App 卡片共享布局策略（#2285）

## 背景

MCP App 卡片（`_meta.ui` → 前端 `tool_ui` block）的判定逻辑目前裂成三份：

1. `apps/web/src/agent/lib/ui-meta.ts` 的严格守卫 `isUiMeta` + 点击打开侧栏时的内容解析。
2. `agent-client` 的弱守卫 `isUiMetaLike` + `toolPreview` 事件发射（archived 规则与 web 各写一套）。
3. `agent-react` 什么都没有：`tool_ui` block 在 SDK 消息流里被静默丢弃。

后果：同一份会话事件，SDK 数据层会为一个缺 `height` 的畸形卡片发 `toolPreview`，内置 Web 却
什么入口都不显示；SDK UI 直接看不到 inline 卡片。这正是 #2285 要消灭的"两套投影逻辑"。

## 设计

共享判定层放在 **agent-client**（数据层，agent-react 与 apps/web 都已依赖它；agent-react 经
`export *` 自动透出），新增 `src/shared/tool-ui-card.ts`：

| 导出 | 职责 | 取代 |
| --- | --- | --- |
| `ToolUiCard` / `isToolUiCard` | 卡片实例 + 严格守卫（target/height/archived 规则） | web `UiMeta`/`isUiMeta`、client `isUiMetaLike` |
| `resolveToolUiCardContent` | 内容解析；archived 绝不回退 resourceUri（刷新不重放 MCP 读取） | client 发射逻辑、web 点击/自动推两处各写的一套 |
| `buildToolUiCardKey` | 实例身份/去重键：uri 按内容、html 按 toolCallId | web `buildToolPreviewKey`、client `deliveredToolPreviews` 键 |
| `isInternalStatusToolUiCard` | 内部「阶段进度」卡片对用户隐藏 | web `isInternalStatusPreview` |
| `isAppDevToolUiCard` | app-dev 应用预览路由判定 | web `isAppDevApplicationPreview` |
| `collectInlineToolUiCards` / `collectPreviewToolUiCards` | 可见性分类：inline 进消息流、preview 进侧栏 | web `getInlineResourceBlocks`/`getPreviewToolCalls` |

样式与状态容器两侧各自实现：web 的侧栏页签栈（ui-store）、SDK 接入方自建面板，都消费同一
份分类、键和终态（archived=终态静态，不再重取）判定。

消费方式：

- **agent-client**：`emitTurnDerivedEvents` 改用严格守卫 + 共享解析/键。畸形卡片（缺
  target/height）不再发 `toolPreview`，与 web 的"不显示入口"对齐（一致降级）。
- **apps/web**：`lib/ui-meta.ts` 改为转发共享判定（保留浏览器特有的
  `resolveBrowserResourceUri`）；`lib/tool-preview.ts` 删除；`ToolPreviewAction`、
  `AssistantTurnBlock`、`event-bridge` 全部改用共享函数。
- **agent-react**：新增 `ToolUiCardView`（静态 sandbox iframe，样式 SDK 自己的）；
  `AssistantTurnBlock` 用 `collectInlineToolUiCards` 收集并在紧凑/展开两种模式下都渲染
  inline 卡片（位置：执行过程区之后、最终回复之前，与 web 的轮次级槽位一致）。preview
  卡片不进消息流——SDK 的"侧栏"是 `toolPreview` 事件，由接入方消费，现已与 web 同一判定。

子智能体循环内的卡片：SDK 的 `AgentLoopBlock` 刻意不展开子循环消息流（见该组件注释），
不属于本次对齐范围。

## 终态与降级（两端一致）

- 卡片来源不明（守卫不通过）→ 不渲染、不发事件、不推侧栏。
- 取消/失败的工具：已产出的卡片按留档 HTML 静态渲染，不重放。
- 历史恢复：agent-client 投影已统一打 `archived`；共享解析保证 archived 只用留档 HTML。

## 非目标

- 不实现 SDK 侧 AppBridge 交互（`__resourceBridge` 动作分发仍只在内置 Web）。
- 不改后端事件形状；不引入新的版本协商。
- SDK 不新增侧栏 UI；接入方继续用 `toolPreview` 事件自建。
