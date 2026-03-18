# 实施计划

- [x] 1. AgentManager 添加活动事件机制
  - 定义 `ActivityEvent`、`ActivityHandler` 类型
  - 添加 `#activityHandlers` Set、`onActivity()` 和 `emitActivity()` 方法（try-catch 隔离）
  - 在 `#runAgent()` 中发射 `agent:start` 和 `agent:end` 事件（end 仅非 root）
  - 本地定义 `ToolExecutionEndEvent`（不在包公共 API 中）
  - _需求：需求 1_

- [x] 2. 创建子智能体活动捕获扩展
  - 实现 `createActivityCaptureExtension(agentId, manager)` 函数
  - 监听 `tool_call` 事件发射 `agent:tool_call`
  - 监听 `tool_execution_end` 事件发射 `agent:tool_result`
  - 在 `#createAgentRecord()` 中将此扩展添加到子智能体的扩展列表
  - _需求：需求 1_

- [x] 3. 创建活动流 Widget 扩展
  - 新建 `pi-prototype/src/activity-feed.ts`
  - Widget 面板：`setWidget` + ring buffer + `activeChildCount` 本地计数
  - Tool call/result 通过 composite key (`agentId:toolCallId`) 配对更新
  - `pendingResult` 标记保护等待回填的行不被溢出移除
  - 三层通知：widget (实时) + `ctx.ui.notify` toast (即时) + `sendMessage` (root 空闲后)
  - `context` 事件过滤 `agent-notification` 消息避免 LLM context 污染
  - Session 生命周期管理（start/switch/shutdown 重置状态、释放订阅）
  - _需求：需求 1、需求 2、需求 3_

- [x] 4. 注册扩展到根 session
  - 在 `index.ts` 中导入并注册 `createActivityFeedExtension`
  - _需求：需求 1_

- [x] 5. 截断工具函数
  - `truncate`（通用，折叠多行 + 清理控制字符）、`truncateArgs`、`truncateResult`
  - `stringifyForActivity`（JSON.stringify 或 String 转换）、`sanitizeForActivity`（控制字符清理）
  - _需求：需求 2_
