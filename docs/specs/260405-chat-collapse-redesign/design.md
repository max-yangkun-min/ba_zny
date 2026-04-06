# 技术设计文档

## 架构概览

本次改动涉及 3 层：后端工具定义（1 个文件）、前端组件（4 个文件）、前端工具展示逻辑（1 个文件）。无数据库/API 变更，无新依赖。

```mermaid
graph TD
  A[MessageList] -->|isLastTurn prop| B[AssistantTurnBlock]
  B -->|展开/折叠决策| C[ToolCallBlock - 简化模式]
  B -->|Agent 工具| D[AgentLoopBlock - 卡片模式]
  B -->|折叠摘要| E[display-utils - 平铺逻辑]
```

## 需要修改的文件清单

### 后端（Python）
1. `host/src/blade_agent/host/tool_host/bash.py` — Bash/BgBash 的 `description` 改为 required

### 前端（TypeScript/React）
2. `web/packages/core/src/components/chat/MessageList.tsx` — 计算 isLastTurn 并传递
3. `web/packages/core/src/components/chat/AssistantTurnBlock.tsx` — 折叠逻辑重写，折叠态 Agent 卡片保留
4. `web/packages/core/src/components/chat/AgentLoopBlock.tsx` — 卡片式重新设计
5. `web/packages/core/src/components/chat/display-utils.ts` — 摘要标签平铺逻辑、工具展示文案

## 详细设计

### 1. Bash description 必填（bash.py）

将 Bash 和 BgBash 的 `required` 数组从 `["command"]` 改为 `["command", "description"]`。

前端做 fallback：如果历史数据中 `description` 为空，展示 `"执行命令行操作"`，不报错。

### 2. 折叠决策逻辑（MessageList + AssistantTurnBlock）

#### isLastTurn 的计算（MessageList）

**关键问题**：用户发新消息后，新 user message 是 `type: "message"` block，不影响最后一个 `assistant_turn` block 的位置。如果用 "最后一个 assistant_turn" 判断，旧 turn 不会在用户发消息后折叠。

**解决方案**：`isLastTurn` 定义为"该 assistant_turn block 后面没有 user message block"。遍历 renderBlocks，找到每个 assistant_turn block，检查它后面是否还有 `type === "message"` 且 `message.role === "user"` 的 block。

```typescript
// MessageList 中计算
const lastTurnKey = useMemo(() => {
  for (let i = renderBlocks.length - 1; i >= 0; i--) {
    const block = renderBlocks[i]
    if (block.type === "assistant_turn") return block.key
    if (block.type === "message" && isUserMessage(block.message)) return null
  }
  return null
}, [renderBlocks])
```

逻辑：从后往前扫描，遇到 assistant_turn 就返回它的 key（它是 last turn）；遇到 user message 就返回 null（最后一个 user message 下面还没有 assistant 回复）。

#### 新的 autoExpanded 逻辑（AssistantTurnBlock）

```typescript
const autoExpanded =
  forceExpanded ||
  hasErrorTool ||
  hasQuestionTool ||
  (isLastTurn && sessionStatus === "waiting_for_input") ||  // 只有最新 turn 响应 waiting_for_input
  isLastTurn  // 最新 turn 始终展开
```

注意：`waiting_for_input` 不再单独作为展开条件，必须 && isLastTurn，避免所有历史 turn 一起展开。

### 3. 折叠态 Agent 卡片保留（AssistantTurnBlock）

**关键问题**：当前折叠是通过 `getCollapsedTurnSegments()` 将 messages 切成 summaryMessages + visibleMessages，折叠态只渲染 visibleMessages。如果 Agent 工具调用在 summaryMessages 的 message 中，会被完全隐藏。

**解决方案**：在折叠态渲染时，除了 ToolSummaryRow 和 visibleMessages，额外从 summaryMessages 中提取所有 Agent 工具调用并渲染其 AgentLoopBlock。

```typescript
// 在折叠态额外渲染的 Agent 工具调用
const summaryAgentToolCalls = useMemo(() => {
  if (expanded) return []
  return summaryMessages
    .flatMap((msg) => msg.tool_calls ?? [])
    .filter((tc) => tc.name === "Agent")
}, [expanded, summaryMessages])
```

渲染顺序（折叠态）：
1. ToolSummaryRow（工具摘要标签）
2. summaryAgentToolCalls → AgentLoopBlock（始终可见的 Agent 卡片）
3. visibleMessages（锚点及之后的内容）

### 4. 摘要标签平铺（display-utils.ts）

修改 `summarizeToolCalls` 函数：

**新行为**：
- `RunSkillTool` → **不聚合**，每个独立展示 `display_name`（如"分析己方兵力"），从 arguments JSON 中解析或使用 `display_name` 字段
- `Bash` → **不聚合**，每个独立展示 `description`（从 arguments JSON 解析），无 description 则 `"执行命令行操作"`
- `BgBash` → **不聚合**，每个独立展示 `description`，无 description 则 `"后台执行命令"`
- `Agent` → **跳过**（Agent 卡片单独渲染，不在摘要行中）
- 其他工具（Read/Write/Edit/Grep 等）→ 保持聚合逻辑不变

实现方式：新增 `INDIVIDUAL_TOOL_NAMES` 集合（`RunSkillTool`、`Bash`、`BgBash`），在 `summarizeToolCalls` 中对属于此集合的工具不走计数聚合，每个调用生成独立的 `ToolSummaryTag`。对 `Agent` 类型直接 skip。

### 5. 工具行展示文案（display-utils.ts）

修改 `getToolDisplayLabel` 函数：

| 工具 | 新展示格式 |
|------|-----------|
| `RunSkillTool` | `调用技能：{display_name}`，无 display_name 则用 `tool_name`，都无则 `调用技能工具` |
| `Bash` | `执行命令行操作：{description}`，无 description 则 `执行命令行操作` |
| `BgBash` | `后台执行：{description}`，无 description 则 `后台执行命令` |
| 其他 | 保持现有 `TOOL_DISPLAY_LABELS` 不变 |

### 6. AgentLoopBlock 卡片重新设计

#### 数据来源

子智能体的操作列表来自 `childMessages`（通过 `loop_name` 过滤）。每个 childMessage 的 `tool_calls` 提供操作详情。操作名称使用 `getToolDisplayLabel()` 转换为用户友好文案。

#### 运行中状态

渲染为卡片（带圆角边框和微弱背景），内容：
- **标题行**：🤖 图标 + Agent description
- **操作列表**：竖向排列，每行一个操作
  - 已完成：`✓ {操作名称}`（绿色）
  - 运行中：`⟳ {操作名称}...`（蓝色，Loader2 旋转动画）
- 操作名称使用 `getToolDisplayLabel(toolCall)` 获取
- Agent 类型的工具调用不在操作列表中展示（避免递归嵌套时产生冗余信息）

#### 完成状态

自动收起为紧凑卡片：
- **标题行**：✅ + description
- **摘要行**：操作名称 inline 平铺，用 `·` 分隔

#### 错误/中断状态

与完成状态布局相同，但：
- **标题行**：⚠️ + description + "已中断"/"出错"
- 边框颜色改为红色/琥珀色

#### 点击展开

点击卡片可展开查看完整子对话内容（保持现有展开逻辑不变）。

#### 与 AssistantTurnBlock 的关系

`AssistantTurnBlock` 在渲染 tool_calls 时，遇到 `name === "Agent"` 的工具调用渲染 `AgentLoopBlock`。折叠摘要行（ToolSummaryRow）跳过 Agent 类型。Agent 卡片始终可见，不受折叠影响（通过设计第 3 节的 summaryAgentToolCalls 机制实现）。

## 测试策略

1. **Lint + TypeScript 类型检查**：`cd web && pnpm lint && pnpm typecheck`
2. **Python 测试**：`uv run pytest tests/` — 确保 Bash description required 不破坏现有测试（如有失败需补充 description 参数）
3. **Mock 场景验证**：在 `/chat-dev` 页面验证视觉效果

## 安全考虑

无安全变更。Bash description 仅影响前端展示文案和 schema 约束，不影响命令执行逻辑。
