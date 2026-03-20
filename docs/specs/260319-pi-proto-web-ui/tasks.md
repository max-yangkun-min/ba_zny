# 实施计划

- [ ] 1. bridge.ts: 补齐 artifact 事件
  - 监听 `tool_execution_start` 事件，缓存 `args` 到 `Map<toolCallId, {toolName, args}>`
  - 在 `tool_execution_end` 中，当 toolName 为 Write/Edit 且非 error 时，发出 artifact 事件
  - 实现 `inferContentType()` 工具函数
  - _需求：需求 1_

- [ ] 2. app.ts: planning:exit 时发出 task:synced
  - 在 `handleSessionManagerEvent` 中 `planning:phase` + `executing` 分支追加逻辑
  - 读取 session workspace 下的 plan.yaml
  - 实现 `planStepsToTasks()` 映射函数（展平嵌套 + 编号）
  - 发出 `task:synced` 事件到 session room
  - _需求：需求 2_
