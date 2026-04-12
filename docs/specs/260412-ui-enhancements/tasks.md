# 实施计划

## 任务 1：基础设施层 — connection-store + ErrorBoundary + Toaster

- **文件**: `connection-store.ts`, `socket.ts`, `AppCrashBoundary.tsx`, `main.tsx`, `apps/web/package.json`, `packages/core/src/index.ts`
- **做什么**: 新建连接状态 store；socket.ts 推送连接事件到 store；新建 AppCrashBoundary 组件；main.tsx 挂载 ErrorBoundary + Toaster；安装 sonner；导出 useConnectionStore
- **完成标准**: `pnpm lint` + `pnpm typecheck` 通过；连接状态变化时 store 正确更新
- **关联决策**: D-05, D-06

## 任务 2：Token 压力指示器 + 连接状态

- **文件**: `use-token-pressure.ts`, `ProgressCircle.tsx`, `SkillStatusBar.tsx`, `ConnectionBanner.tsx`, `ChatView.tsx`, `GlobalHeader.tsx`
- **做什么**: 实现 useTokenPressure hook；ProgressCircle SVG 组件；SkillStatusBar 集成 token 环 + 连接状态点；ConnectionBanner 断线横幅；ChatView 挂载 banner；GlobalHeader 显示连接状态
- **完成标准**: `pnpm lint` + `pnpm typecheck` 通过
- **关联决策**: D-01, D-06

## 任务 3：工具渲染器 Registry + 专属渲染器（已完成）

- **文件**: `tool-renderers/registry.ts`, `BashRenderer.tsx`, `FileEditRenderer.tsx`, `FileReadRenderer.tsx`, `SearchRenderer.tsx`, `ToolCallBlock.tsx`, `display-utils.ts`
- **做什么**: 实现 registry + 4 个专属渲染器；ToolCallBlock 保留统一外壳，expanded body 委托 registry；display-utils 补齐工具名映射
- **完成标准**: `pnpm lint` + `pnpm typecheck` 通过；AskUserQuestion / resourceHTML 特殊分支不受影响
- **关联决策**: D-02

## 任务 4：Turn 折叠 + Sticky 状态头 + Turn 导航 Rail

- **文件**: `AssistantTurnBlock.tsx`, `StickyStatusBar.tsx`, `TurnNavRail.tsx`, `MessageList.tsx`, `ChatView.tsx`, `message.ts`, `chat-store.ts`
- **做什么**: AssistantTurnBlock 增强折叠逻辑（历史 turn 默认折叠）；新建 StickyStatusBar；新建 TurnNavRail；MessageList 内部改为双列布局；ChatMessage 补 duration_ms 透传
- **完成标准**: `pnpm lint` + `pnpm typecheck` 通过；StickToBottom 自动吸底不受影响
- **关联决策**: D-03, D-07

## 任务 5：会话列表增强 + 输入历史 + ChatInput 断线禁用（已完成）

- **文件**: `SessionDropdown.tsx`, `use-input-history.ts`, `ChatInput.tsx`
- **做什么**: SessionDropdown 添加搜索、时间分组、相对时间、状态标识；实现 useInputHistory hook；ChatInput 集成输入历史 + 断线禁用
- **完成标准**: `pnpm lint` + `pnpm typecheck` 通过
- **关联决策**: D-04
