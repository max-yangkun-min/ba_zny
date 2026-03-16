# 技术设计

## 架构概览

将 PlanVisualization 从聊天流中移至右侧面板的独立"规划"tab。聊天流中替换为轻量的 PlanSummaryCard 摘要卡片。

**核心原则**：右侧面板的 PlanVisualization **直接从现有 store 读取数据**，不在 ui-store 中复制一份 planContext。避免双写数据源。

```mermaid
graph LR
  subgraph 中间面板
    ML[MessageList] --> PSC[PlanSummaryCard]
  end
  subgraph 右侧面板
    RP[RightPanel] --> PT["规划 Tab"]
    PT --> PV[PlanVisualization]
  end
  PSC -- "点击 → setActiveRightTab('plan')" --> UiStore
  ChatStore -- "messages" --> PV
  SessionStore -- "status, mode" --> PV
  UiStore -- "activeRightTab" --> RP
```

## 核心改动

### 1. ui-store 扩展

在 `useUiStore` 中新增：

```typescript
// 右侧面板 tab 状态
activeRightTab: "background" | "skills" | "plan" | "preview"
setActiveRightTab: (tab: ActiveRightTab) => void

// 规划面板显示的 session ID（跟随 activeSessionId，但可独立控制）
planSessionId: string | null
setPlanSessionId: (id: string | null) => void
```

**不在 ui-store 中存储 planContext 和 planCallbacks**。理由（来自 Codex 审查）：
- 规划消息已在 `chat-store` 中，复制一份制造双写源
- 回调引用存全局 store 有 stale closure 风险且没有 session 维度

**pushArtifact 联动**：修改 `pushArtifact` 在设置 `rightPanelCollapsed: false` 的同时设置 `activeRightTab: "preview"`，确保预览功能不被新 tab 状态打断。

### 2. RightPanel 改造

- 删除 `activity` tab 和 ActivityPanel 引用
- 新增 `plan` tab
- tab 顺序：`background`（后台任务）→ `skills`（技能）→ `plan`（规划）→ `preview`（预览）
- tab 状态从组件内部 `useState` 改为从 `useUiStore.activeRightTab` 读取
- "规划"tab 内容：**RightPanel 自己读取 chat-store 和 session-store**，提取当前 session 的规划消息，渲染 PlanVisualization

```typescript
// RightPanel 内部的规划 tab 渲染逻辑
function PlanTab({ sessionId }: { sessionId: string }) {
  const messages = useChatStore(s => s.messages[sessionId] ?? [])
  const session = useSessionStore(s => s.sessions.find(ss => ss.id === sessionId))
  const allSkills = useSkills()
  const mode = useSessionStore(s => s.modes[sessionId] ?? "planning")

  // 提取最新 planning phase 的消息
  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])

  // 构造 onAnswer/onConfirmPlan —— 直接调用 socket，绑定 sessionId
  const send = useCallback((msg, sendMode) => getSocket().send(sessionId, msg, sendMode), [sessionId])
  const onConfirmPlan = useCallback((action, text) => {
    if (action === "execute") send("计划已确认，开始执行", "executing")
    else if (text) send(text, "planning")
  }, [send])
  const onAnswer = useCallback((msg) => send(msg, mode), [send, mode])

  return <PlanVisualization messages={planMessages} ... />
}
```

**关键**：`onAnswer` 和 `onConfirmPlan` 在 RightPanel 内部通过 `getSocket().send()` 直接构造，绑定当前 `sessionId`，避免了 stale closure 问题。

### 3. MessageList 改造

- `planning_phase` block 不再渲染完整的 PlanVisualization
- 改为渲染新的 `PlanSummaryCard` 组件
- **自动切换逻辑**：仅在"实时进入规划"时触发（`!block.closed && isSessionActive`），历史加载的已关闭规划块不触发 tab 切换
- 自动展开右侧面板并切到"规划"tab（如果面板折叠）

```typescript
// 区分实时规划 vs 历史加载
if (!block.closed && isSessionActive) {
  // 实时进入规划 → 自动切 tab + 展开面板
  useUiStore.getState().setActiveRightTab("plan")
  if (useUiStore.getState().rightPanelCollapsed) {
    useUiStore.getState().toggleRightPanel()
  }
}
```

### 4. 新增 PlanSummaryCard 组件

路径：`web/packages/core/src/components/plan/PlanSummaryCard.tsx`

功能：
- 显示规划标题（用户意图）
- 显示当前状态（进行中/已完成/出错/中断）
- 显示阶段进度指示（●○○）
- 完成后显示技能数量和步骤数量
- 完成后显示"开始执行"和"修改"按钮
- 点击卡片切到右侧"规划"tab
- 点击"修改"展开 textarea
- 点击"开始执行"触发 onConfirmPlan("execute")

**操作按钮的显示条件**：严格复用现有条件 `isWaitingForInput && !isStreaming && data.lastPauseTool === "ExitPlanMode"`，已关闭或已执行的规划块不显示操作按钮。`onConfirmPlan` 仅在 `!block.closed` 时传入。

数据来源：复用 `parsePlanMessages()` 解析规划消息，提取摘要信息。

### 5. PlanVisualization 调整

- 移除 `ConfirmPlanContent` 组件（确认操作移到 PlanSummaryCard）
- 移除 `PlanOverlay` portal（不再需要全屏 Modal）
- PlanningLog 在 `isComplete` 时 `expanded` 默认为 `false`
- AskUserQuestionBlock 保留在右侧面板中（问卷仍在规划面板内显示）

### 6. extractLatestPlanMessages 工具函数

新增工具函数，从完整消息列表中提取最新一段规划消息（`planning_enter` 到 `planning_exit` 之间，或最后一个未关闭的规划段）。供 RightPanel 的 PlanTab 使用。

路径：`web/packages/core/src/components/plan/extract-plan-messages.ts`

### 7. Session 切换时清理

在 RightPanel 中，当 `activeSessionId` 变化时：
- 如果新 session 没有规划消息，"规划"tab 显示空状态提示
- 不需要手动清理 store，因为数据直接从 chat-store 按 sessionId 读取

### 8. 自动展开面板

在触发自动切到"规划"tab 时检查：如果 `rightPanelCollapsed === true`，调用 `toggleRightPanel()` 展开。

## 需要修改的文件清单

| 文件 | 改动 |
|------|------|
| `web/packages/core/src/stores/ui-store.ts` | 新增 activeRightTab 状态和 setter；pushArtifact 联动切到 preview tab |
| `web/packages/core/src/index.ts` | 导出新增的类型 |
| `web/packages/core/src/components/plan/PlanSummaryCard.tsx` | **新增**，规划摘要卡片 |
| `web/packages/core/src/components/plan/extract-plan-messages.ts` | **新增**，提取最新规划消息段 |
| `web/packages/core/src/components/plan/PlanVisualization.tsx` | 移除 ConfirmPlanContent 和 PlanOverlay，PlanningLog 默认折叠 |
| `web/packages/core/src/components/chat/MessageList.tsx` | planning_phase 改为渲染 PlanSummaryCard，实时规划时触发 tab 切换 |
| `web/apps/web/src/components/layout/RightPanel.tsx` | 删除 activity tab，新增 plan tab，PlanTab 直接读 store 渲染 |

## 测试策略

1. **流式场景**：启动规划模式，验证右侧面板自动切换到"规划"tab，动画正常播放
2. **历史加载**：刷新页面后，包含规划的历史消息应正确显示摘要卡片，右侧显示最新规划，**不自动切 tab**
3. **操作交互**：摘要卡片的"开始执行"和"修改建议"功能正常；已关闭的历史规划不显示操作按钮
4. **面板折叠**：面板折叠状态下开始规划，验证自动展开
5. **tab 切换**：规划中手动切到其他 tab，规划完成后不强制切回
6. **多次规划**：同一 session 多次规划，右侧始终展示最新
7. **session 切换**：切到无规划的 session，规划 tab 显示空状态
8. **预览兼容**：artifact 预览仍能正常打开右侧面板并切到 preview tab

## 安全考虑

无新增安全风险，所有数据流均为前端内部状态传递。
