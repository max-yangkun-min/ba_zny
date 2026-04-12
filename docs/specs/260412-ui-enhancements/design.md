# 技术设计：Web 前端 UI 增强

## 架构概览

本批次改动全部发生在 `web/` 工作区内，**不修改后端接口**。但现有前端数据模型存在两处硬约束，需要在设计上显式处理：

- `TurnProjection.usage` 在前端类型中是 `Record<string, unknown> | null`，后端测试里稳定出现的是 `total_tokens`，`prompt_tokens` / `completion_tokens` 不是必有字段
- `TurnProjection` / `ChatMessage` 当前没有稳定的 turn 级时间戳，因此导航 rail 无法可靠展示“某时某分”的时间信息

因此本批实现遵循两个原则：

1. 优先复用现有 store、滚动容器和消息分组逻辑，不重写聊天主干
2. 对缺失字段做前端降级，避免把当前代码里不存在的数据结构写死

变更分为 4 层：

```text
共享基础设施               聊天呈现层                     应用层集成
──────────────────       ─────────────────────────     ─────────────────────────
connection-store         ToolRendererRegistry         AppCrashBoundary
useInputHistory          BashRenderer                 Toaster 挂载
useTokenPressure         FileEditRenderer             SessionDropdown 增强
                         FileReadRenderer             GlobalHeader 连接状态
                         SearchRenderer
                         StickyStatusBar
                         TurnNavRail
                         ProgressCircle
                         ConnectionBanner
```

## 文件清单与改动说明

以下路径均以仓库根目录为准。

### 新增文件

| 文件路径 | 说明 | 关联决策 |
|---------|------|---------|
| `web/packages/core/src/components/chat/tool-renderers/registry.ts` | 工具渲染器注册表与 lookup helper | D-02 |
| `web/packages/core/src/components/chat/tool-renderers/BashRenderer.tsx` | `Bash` / `BgBash` 终端风格渲染 | D-02 |
| `web/packages/core/src/components/chat/tool-renderers/FileEditRenderer.tsx` | `Write` / `Edit` 文件写入与 diff 预览 | D-02 |
| `web/packages/core/src/components/chat/tool-renderers/FileReadRenderer.tsx` | `Read` 文件内容预览与代码高亮 | D-02 |
| `web/packages/core/src/components/chat/tool-renderers/SearchRenderer.tsx` | `Ls` / `Grep` / `WebSearch` / `WebFetch` 结果渲染 | D-02 |
| `web/packages/core/src/components/chat/StickyStatusBar.tsx` | 聊天区顶部 sticky 状态条 | D-03 |
| `web/packages/core/src/components/chat/TurnNavRail.tsx` | turn 导航 rail | D-03 |
| `web/packages/core/src/components/chat/ProgressCircle.tsx` | token 压力环形进度组件 | D-01 |
| `web/packages/core/src/components/chat/ConnectionBanner.tsx` | 断线横幅 | D-06 |
| `web/packages/core/src/stores/connection-store.ts` | WebSocket 连接状态 store | D-06 |
| `web/packages/core/src/hooks/use-input-history.ts` | 会话级输入历史 hook | D-04 |
| `web/packages/core/src/hooks/use-token-pressure.ts` | token 压力计算 hook | D-01 |
| `web/apps/web/src/components/common/AppCrashBoundary.tsx` | 应用级崩溃兜底 UI | D-05 |

### 修改文件

| 文件路径 | 改动内容 | 关联决策 |
|---------|---------|---------|
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | 保留统一外壳；内部 body 走 registry；保留 `AskUserQuestion` / `resourceHTML` 特殊分支 | D-02 |
| `web/packages/core/src/components/chat/display-utils.ts` | 统一工具名标准化；补齐 `WebSearch` / `WebFetch` / `BgBash` / `Ls` 等映射；扩展 `Read` 文件路径提取 | D-02 |
| `web/packages/core/src/components/chat/AssistantTurnBlock.tsx` | 基于现有折叠逻辑升级为 turn 级折叠；状态持久化改用 `useCardState` | D-07 |
| `web/packages/core/src/components/chat/MessageList.tsx` | 保持 `StickToBottom` 根滚动容器；在内容区接入 rail 和 sticky 状态条；为 turn 挂载锚点 | D-03 |
| `web/packages/core/src/components/chat/ChatView.tsx` | 集成 `ConnectionBanner`；为 `MessageList` / `SkillStatusBar` / `ChatInput` 提供一致的横向布局壳 | D-03, D-06 |
| `web/packages/core/src/components/chat/ChatInput.tsx` | 集成 `useInputHistory`；在 tiptap `keydown` 中处理 ↑↓/Escape；断线时禁用发送 | D-04, D-06 |
| `web/packages/core/src/components/chat/SkillStatusBar.tsx` | 增加 token 压力与连接状态展示 | D-01, D-06 |
| `web/packages/core/src/api/socket.ts` | 将 socket 生命周期事件同步到 `connection-store` | D-06 |
| `web/packages/core/src/schemas/message.ts` | 为 `ChatMessage` 增加可选 `duration_ms`，支持 turn 概要展示耗时 | D-07 |
| `web/packages/core/src/stores/chat-store.ts` | `projectionToMessage()` 透传 `turn.duration_ms` | D-07 |
| `web/packages/core/src/index.ts` | 导出 `useConnectionStore`，供 `GlobalHeader` 使用 | D-06 |
| `web/apps/web/src/main.tsx` | 挂载 `AppCrashBoundary` 与 `Toaster` | D-05, D-06 |
| `web/apps/web/src/components/session/SessionDropdown.tsx` | 搜索、时间分组、相对时间、状态展示 | — |
| `web/apps/web/src/components/layout/GlobalHeader.tsx` | 展示连接状态；监听重连成功 toast | D-06 |
| `web/apps/web/package.json` | 新增 `sonner` 依赖 | D-06 |

## 关键设计决策

### D-01：Token 压力计算

`useTokenPressure(sessionId)` 不做“跨 turn 累加”，因为那会重复计算历史上下文。正确做法是：

1. 从 `useChatStore.turns[sessionId]` 中找到**最新一个有 `usage` 的 root assistant turn**
2. 从 `usage` 中按兼容顺序提取：
   - 输入 token：`prompt_tokens` 或 `input_tokens`
   - 输出 token：`completion_tokens` 或 `output_tokens`
   - 总 token：`total_tokens`
3. `usedTokens` 优先取 `total_tokens`；若缺失则回退为 `input + output`
4. 若输入/输出明细缺失，详情弹窗显示“暂无明细”，但总量仍可展示

```typescript
type TokenPressure = {
  inputTokens: number | null
  outputTokens: number | null
  usedTokens: number
  totalWindow: number
  percentage: number
  level: "low" | "medium" | "high"
}
```

上下文窗口大小先按模型名做前端映射；未知模型回退 `128_000`。该 hook 只在 `SkillStatusBar` 中消费，并通过 `useMemo` 基于 turns 计算。

### D-02：工具渲染器 registry

现有 `ToolCallBlock.tsx` 已承担 3 个职责：

- `AskUserQuestion` 特殊卡片
- `resourceHTML` 预览推送与 inline iframe
- 通用折叠外壳（状态、名称、展开收起、文件链接）

因此 registry **不能直接替换整个 `ToolCallBlock`**，否则会破坏现有特殊逻辑。改为：

```typescript
type ToolRendererProps = {
  toolCall: ToolCallInfo
  sessionId?: string
}

type ToolRenderer = React.FC<ToolRendererProps>

// ToolCallBlock 内部：
// 1. 先处理 AskUserQuestion / resourceHTML
// 2. 始终渲染统一 header shell
// 3. expanded 时按 key 选择专用 body renderer，否则 fallback 到现有 JSON + result 视图
```

工具名 lookup 分两层：

1. 先走 `display-utils.ts` 的标准化名称
2. 再补一层“现有 alias 未覆盖、但后端真实存在”的名称映射

本批专属渲染器覆盖：

- `Bash` / `BgBash` → `BashRenderer`
- `Write` / `Edit` → `FileEditRenderer`
- `Read` → `FileReadRenderer`
- `Ls` / `Grep` / `WebSearch` / `WebFetch` → `SearchRenderer`

其余工具（如 `Agent`、`Artifact`、`RunSkillTool`、`AskUserQuestion`、`FinishTask`、`ExitPlanMode`）统一走 fallback，不强行定制。

额外兼容要求：

- `display-utils.ts` 需要补齐 `WebSearch` / `WebFetch` 的显示名称
- `extractToolFilePath()` 需要支持 `Read`，否则 header 无法展示读文件路径
- `SearchRenderer` 需兼容不同结果格式：
  - `Ls`: 纯 JSON 数组
  - `Grep`: `"搜索路径: ...\n[JSON]"` 文本
  - `WebSearch`: JSON 数组
  - `WebFetch`: `{ summary, results }`

### D-03：TurnNavRail 布局与滚动同步

不能把 `MessageList` 最外层直接改成“rail + scroll 区”的横向 flex，因为当前根节点是 `StickToBottom` 滚动容器，改坏后会影响：

- 自动吸底
- `ScrollToBottomButton`
- sticky 定位基准

兼容方案：

1. 保持 `StickToBottom` 作为 `MessageList` 根节点不变
2. 在 `StickToBottom.Content` 内部改成两列布局：
   - `md` 以上：`180px + 主消息列`
   - `sm` 以下：只保留主消息列
3. `TurnNavRail` 放在左列，使用 `sticky top-6`
4. `SkillStatusBar` 与 `ChatInput` 采用同一套两列壳布局，在左列放空白占位，保证与消息列对齐

```text
ChatView
├─ MessageList
│  └─ StickToBottom
│     └─ Content
│        └─ grid(md:[180px_minmax(0,48rem)])
│           ├─ TurnNavRail
│           └─ 消息列
├─ SkillStatusBar   // 同列宽壳，左列占位
└─ ChatInput        // 同列宽壳，左列占位
```

当前活跃 turn 高亮不采用 `react-intersection-observer` 默认 viewport 方案，而复用现有 `SteppedMessageView.tsx` 的思路：

- 在 `MessageList` 内探测真实滚动容器
- `scroll` 事件通过 `requestAnimationFrame` 节流
- 根据各 turn 锚点相对滚动容器的位置计算“当前最接近可视区顶部 15% 的 turn”

这样能和 `StickToBottom` 的内嵌滚动容器兼容。

rail 条目内容：

- 主文案：上一条用户消息摘要；若缺失则回退为 assistant 首句摘要
- 次级文案：当前先展示“第 N 轮”或状态标签

说明：现有 projection 没有 turn 时间戳，因此本批不把“时间戳”写死在 UI 设计中；若后端后续补字段，再替换次级文案。

### D-04：输入历史

`useInputHistory` 仅接入 `web/packages/core/src/components/chat/ChatInput.tsx`，**不接入 `HomeInput.tsx`**。原因是首页输入框没有稳定 `sessionId`，与“按会话隔离”的决策冲突。

hook 设计：

```typescript
function useInputHistory(storageKey: string) {
  // addEntry(text): 仅在发送成功后写入，最多保留 50 条
  // navigateUp(): 返回上一条
  // navigateDown(): 返回下一条或草稿
  // resetCursor(): 退出历史浏览，回到当前草稿
}
```

在 `ChatInput.tsx` 的 tiptap `handleDOMEvents.keydown` 中处理：

- mention 菜单打开时不劫持方向键
- `ArrowUp`: 仅在输入框为空时进入历史
- `ArrowDown`: 历史浏览中向前
- `Escape`: 清空当前历史浏览状态，恢复草稿
- `Enter`: 保持现有发送逻辑，仅在成功发送后 `addEntry()`

### D-05：ErrorBoundary 层级

全局崩溃兜底优先复用现有 `@sentry/react`：

```tsx
<AppCrashBoundary>
  <App />
</AppCrashBoundary>
```

其中：

- `AppCrashBoundary` 位于 `web/apps/web/src/components/common/AppCrashBoundary.tsx`
- `main.tsx` 负责挂载该边界
- fallback UI 提供错误摘要、复制错误信息、刷新页面

聊天区内不再额外引入一套“全局 ErrorBoundary”组件文件，而是在 `ToolCallBlock` / `ChatView` 内用轻量 inline fallback 处理局部渲染失败与连接错误卡片，避免重复实现边界体系。

### D-06：连接状态

新增 `useConnectionStore`：

```typescript
interface ConnectionState {
  status: "connecting" | "connected" | "disconnected"
  reconnectAttempt: number
  lastConnectedAt: number | null
  lastDisconnectedAt: number | null
  hasEverConnected: boolean
}
```

`socket.ts` 需要监听并同步这些事件：

- `connect`
- `disconnect`
- `connect_error`
- `reconnect_attempt`

消费位置：

- `ChatView`: `ConnectionBanner`
- `SkillStatusBar`: 状态点
- `ChatInput`: 断线时禁用发送按钮与 Enter 发送
- `GlobalHeader`: 展示全局连接状态，并在“先断开、后恢复”时触发一次 toast

由于当前项目没有现成 toast 基础设施，本批新增 `sonner`，在 `main.tsx` 挂载 `Toaster`。

### D-07：Turn 级折叠

当前 `AssistantTurnBlock.tsx` 已具备“摘要行 + 局部折叠”基础，不需要新增 `defaultCollapsed` prop，也不需要额外的 `TurnSummaryCard.tsx`。

改造方式：

1. 使用 `useCardState("turn-expanded:" + turnKey, initialExpanded)` 持久化展开状态
2. `initialExpanded` 复用现有自动展开条件：
   - `forceExpanded`
   - 有错误工具
   - 有 `AskUserQuestion`
   - `isLastTurn`
   - `sessionStatus === "waiting_for_input"`
   - `isStreaming`
3. 历史完成 turn 默认折叠为单行概要
4. 概要展示：
   - 工具调用计数
   - 已知耗时（来自最后一条 message 的 `duration_ms`）
   - 最后一段自然语言摘要

为支持“耗时”展示，需要把 `turn.duration_ms` 从 `TurnProjection` 透传到 `ChatMessage`。

## 技术栈与依赖

- 环形进度：纯 SVG，无新依赖
- 代码高亮：复用现有 `shiki`
- 相对时间：`Intl.RelativeTimeFormat`
- rail 滚动同步：复用原生 `scroll` + `requestAnimationFrame`，不新增观察库耦合
- toast：新增 `sonner`

## 已知约束

- `TurnProjection.usage` 不保证一定包含输入/输出明细，所以 token 详情弹窗必须支持“只有总量”的降级展示
- 现有 projection 没有 turn 时间戳，rail 条目首版不能严格满足“摘要 + 时间戳”的组合，只能先用序号或状态替代
- 现有工具调用投影没有 per-tool duration，工具外壳中的“耗时”字段本批不实现；该能力需要后端补充数据
- Web 工作区当前没有现成的前端组件测试基建；若要写 hook / component 单测，需要另开测试基建任务

## 验证策略

- `pnpm lint`
- `pnpm typecheck`
- 手工回归以下场景：
  - 长对话下 rail 跳转、高亮、移动端隐藏
  - `Bash` / `Read` / `Write` / `Edit` / `Ls` / `Grep` / `WebSearch` 渲染
  - 断线、重连、发送禁用、恢复 toast
  - 历史 turn 默认折叠、手动展开后刷新保持
  - 输入历史的 ↑↓/Escape 与 tiptap mention 菜单不冲突
