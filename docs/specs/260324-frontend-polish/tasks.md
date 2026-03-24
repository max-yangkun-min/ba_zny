# 实施计划

- [x] 1. 增强 useSkills hook 并新建 SkillStatusBar 组件
  - 修改 `web/packages/core/src/hooks/use-skills.ts`：返回 `{ skills, status, count }`，区分 loading/connected/error
  - 新建 `web/packages/core/src/components/chat/SkillStatusBar.tsx`
  - 在 `ChatView.tsx` 中 ChatInput 上方插入 SkillStatusBar
  - _需求：需求 1_

- [x] 2. 修复 appendToolResult 匹配逻辑
  - 修改 `web/packages/core/src/stores/chat-store.ts`：appendToolResult 两阶段搜索（精确 loop_name → 回退全局）
  - 确认历史加载路径 `session-store.ts` 一致性
  - _需求：需求 2_

- [x] 3. 后端：agent:start 事件携带 tool_call_id
  - 修改 `core/src/blade_agent/core/executor/agent_loop.py`：`_run_fork` 中注入 `_tool_call_id` 到 args
  - 修改 `core/src/blade_agent/core/executor/fork.py`：`fork_impl` 开头 `args.pop("_tool_call_id")`，在 `agent:start` emit 中加入
  - _需求：需求 3_

- [x] 4. 后端：历史 API 返回子智能体数据
  - 修改 `core/src/blade_agent/core/session.py`：`build_ui_context()` 合并子智能体 JSONL
  - _需求：需求 3_

- [x] 5. 前端 Store：agentLoops 映射和 per-loop 流式缓冲
  - 修改 `web/packages/core/src/stores/chat-store.ts`：新增 agentLoops 状态、registerAgentLoop/updateAgentLoopStatus 方法
  - 修改 `web/packages/core/src/api/socket.ts`：处理 agent:start/agent:end 事件
  - 流式缓冲 streamingText/streamingReasoning 改为 per-loop
  - _需求：需求 3_

- [x] 6. 前端渲染：AgentLoopBlock 折叠面板组件
  - 新建 `web/packages/core/src/components/chat/AgentLoopBlock.tsx`
  - 修改 `ToolCallBlock.tsx`：Agent 工具调用委托 AgentLoopBlock
  - 修改 `MessageList.tsx`：过滤已收纳的子智能体消息
  - _需求：需求 3_

- [x] 7. 历史加载兼容：重建 agentLoops 映射
  - 修改 `web/packages/core/src/stores/session-store.ts`：loadSession 后从消息重建映射
  - _需求：需求 3_
