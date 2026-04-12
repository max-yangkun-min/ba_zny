# 实现反思：Web 前端 UI 增强

## 本次修正

### 代码质量

1. 移除了 `resourceHTML` 互动桥接、`pendingContexts`、`draftAppend` 这一整条超范围链路。
   这部分不在需求 1-9 中，却把 `ToolCallBlock`、`ChatInput`、`session-store`、预览面板和 core 导出面都耦合了起来，属于典型的 scope creep。

2. 修复了工具名标准化只做了一半的问题。
   原实现虽然在 `display-utils.ts` 里引入了 `formatToolName()`，但 `ToolCallBlock`、`AssistantTurnBlock`、`MessageList` 仍直接用原始 `toolCall.name` 判断 `AskUserQuestion`、`Agent`、`ExitPlanMode`。一旦后端发送 snake_case 工具名，专属渲染、默认展开和计划确认链路都会失效。现在这些判断已统一走标准化名称。

3. 修复了默认模式来源不一致的问题。
   `session-store` 的默认模式是 `executing`，但 `ChatView` 和 `GlobalHeader` 仍回退到 `planning`。这会导致新会话在数据回填前显示错误模式，并可能把首条消息误发到规划模式。现在 UI 缺省值已与 store 保持一致。

4. 收敛了会话下拉中的低质量交互细节。
   补了搜索输入的可访问名称、搜索语义、焦点反馈、非认证字段的 `autocomplete`/`spellCheck` 配置，并把多处 `transition-all` 改为更具体的过渡属性，减少无意义动画和潜在性能噪音。

### 架构合理性

1. `ToolCallBlock` 应继续只承担两层职责：
   一层是统一外壳；
   一层是 registry 选择 body renderer。
   `resourceHTML` 这种“再开一条旁路到预览面板并注入消息桥接”的能力不属于本批需求，继续塞在这里会让工具渲染边界失焦。

2. `session-store` 不应承载一次性 UI 桥接状态。
   `pendingContexts`、`draftAppends` 实际上只是 `resourceHTML` 交互用的临时状态，不是会话核心状态。把它们塞进全局 session store 会抬高 store 复杂度，也增加跨页面副作用。

3. 模式默认值必须只有一个真实来源。
   这类“store 默认值是 A，消费端兜底是 B”的实现，很容易在首屏、刷新和乐观更新阶段出现幽灵状态。现在已回到 `session-store` 单点定义。

## Scope Reduction 逐条核对

### 需求 1 — Token 压力指示器

- 状态：满足
- 说明：环形进度、颜色分级、hover 详情、>80% 提示都已覆盖。

### 需求 2 — 工具调用定制渲染

- 状态：部分满足
- 已覆盖：Bash / file_write / file_edit / file_read / grep / glob / web_search / fallback。
- 剩余缺口：验收标准 7 要求“统一外壳包含耗时”，但当前投影没有稳定的 per-tool duration，前端无法可靠实现。

### 需求 3 — Sticky 状态头

- 状态：满足
- 说明：sticky 状态条、实时计时、点击跳到最新位置、完成后消失均已覆盖。

### 需求 4 — 全局 ErrorBoundary

- 状态：部分满足
- 已覆盖：全局崩溃页、复制错误信息、刷新页面、断线横幅、重连恢复 toast。
- 剩余缺口 1：验收标准 2 的措辞是“在工具调用区域显示错误卡片”，当前实现采用聊天区横幅，用户可见但不是严格意义上的“工具卡片”。
- 剩余缺口 2：验收标准 3 要求移除现有 `alert()`；仓库内仍有多处 legacy `alert()`，但位于本次 diff 外，按限制未改动。

### 需求 5 — 回合导航 Rail

- 状态：部分满足
- 已覆盖：rail 布局、摘要、点击跳转、当前 turn 高亮、窄屏隐藏。
- 剩余缺口：验收标准 2 要求时间戳；当前前端数据模型仍缺稳定的 turn 级时间戳。我已把 rail 文案改成“有时间戳就展示，无时间戳回退为第 N 轮/进行中”，但这仍属于降级方案，不是完全满足。

### 需求 6 — 会话列表增强

- 状态：满足
- 说明：相对时间、状态标识、按时间分组、搜索过滤均已覆盖。

### 需求 7 — 输入历史

- 状态：满足
- 说明：↑ / ↓ / Escape / sessionStorage 最近 50 条均已覆盖。

### 需求 8 — WebSocket 连接状态可视化

- 状态：满足
- 说明：状态指示器、断线横幅、恢复 toast、断线禁用发送均已覆盖。

### 需求 9 — Turn 级折叠 + 概要

- 状态：满足
- 说明：历史 turn 默认折叠、最新 turn 展开、执行中始终展开、用户可手动切换均已覆盖。

## 建议提交拆分

- `fix(ui): 移除超出需求范围的 resourceHTML 互动桥接`
- `fix(ui): 统一工具名标准化判断以修复专属渲染失效`
- `fix(ui): 修正会话默认模式回退值不一致`
- `fix(ui): 补齐会话下拉的可访问性与交互细节`

## 验证结果

- `cd web && pnpm lint`
  通过；存在 7 条仓库既有 warning，均位于本次未修改文件。
- `cd web && pnpm typecheck`
  通过。
- `cd web && pnpm build`
  通过；仍有 Vite 大 chunk warning，但不影响构建成功。
