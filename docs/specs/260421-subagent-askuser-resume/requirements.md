# 需求文档 — 子智能体 AskUserQuestion 暂停与恢复

## 简介

当前子智能体（fork agent）调用 `AskUserQuestion` 后，child agent_loop 因 `pause_on_tools` 正确暂停并返回 `finish_reason="paused"` + `pause_tool={...}`，但 `spawn_fork_agent` 在把 `AgentLoopResult` 转成 `ToolResult` 时丢弃了 `pause_tool` 字段，只保留 `output`。父 loop 因此把"子智能体在问问题"误当成"子智能体的最终总结"，继续下一轮 LLM 调用。

**期望行为**：child 调 `AskUserQuestion` 时，父和 child 同时暂停；用户在前端回答后，child 从暂停点继续运行直到 child 自己完成；child 的最终 output 再作为 `ToolResult` 还给父 loop 继续。

## 关键决策

- **D-01**：只支持一层 fork（parent + child 两层）。child 不能再 fork，因此 pause/resume 不需要支持任意深度嵌套。
- **D-02**：Resume 模型 = "继续 child loop 直到完成再还父"。父 loop 在用户答完之前完全冻结；child 从暂停点继续跑自己的 agent_loop；child 跑到正常 `completed` 后，把 output 包装成 `ToolResult` 还给父，父再继续下一轮。
- **D-03**：答案路由 = 后端用 `tool_call_id` 反查 `loop_name`。前端 `askuser_answer` payload 保持不变（已带 `tool_call_id`），后端在 session 层维护 `tool_call_id → pause 上下文` 的映射，写历史时用真实 `loop_name` 而非硬编码 `"root"`；resume 时根据这个映射决定走 root-resume 还是 child-resume 路径。
- **D-04**：UI 表现 = 问题卡片上标注来源子智能体。pause 投影里带上 child 的 `description`（fork 启动时已有），前端问题卡片显示"子智能体「XXX」在等待回答"。

## 需求

### 需求 1 — pause 冒泡

**用户故事：** 作为使用 fork 机制的开发者，我希望 child 暂停时父也暂停，以便用户回答能正确路由到 child。

#### 验收标准

1. 当 child agent_loop 因 `pause_on_tools` 返回 `finish_reason="paused"` 时，`spawn_fork_agent` 不能把这个结果直接转成普通 `ToolResult` 返回给父。
2. 当 child 暂停时，父 agent_loop 也应该立即返回 `finish_reason="paused"`，并且父的 `pause_tool` 字段能让 orchestrator 识别出这是 child 触发的 pause。
3. 当 child 暂停时，orchestrator 能产出与 root-level AskUserQuestion 结构一致的投影（供前端渲染问题卡片），但附带 `description`（子智能体任务简述）。

### 需求 2 — child 状态保存

**用户故事：** 作为 agent 运行时，我需要在 child 暂停时保留它的所有执行状态，以便用户回答后能无损恢复。

#### 验收标准

1. 当 child 暂停时，系统应该保存：child 的 `history`（包括已完成的工具调用）、`system_prompt`、`tool_registry`、剩余的 `max_turns`、`loop_name`、`trace_context`、以及触发 pause 的 `tool_call_id` 和 `pause_tool` 元数据。
2. 当 session 在 child 暂停期间被持久化/重新加载时，child 暂停状态应该可以恢复（可挂在 SessionIndex 或专门的 in-memory registry，细节留给 design，但必须允许跨请求恢复 —— 因为用户可能过几分钟才回答）。
3. 当同一 session 中再次触发新 chat（非 resume）时，如果 child 的 pause 还没被消费，行为应明确定义（建议：拒绝并返回错误，提示用户先回答挂起的问题）。

### 需求 3 — 答案路由与 resume

**用户故事：** 作为前端提交答案的用户，我希望答案能正确送回 child 而不是 root，以便 child 能基于我的回答继续工作。

#### 验收标准

1. 当后端收到带 `askuser_answer.tool_call_id` 的 `chat:send` 时，如果 `tool_call_id` 对应某个 child pause，答案应写入 child 的历史（用 child 的 `loop_name`），而不是硬编码 `"root"`。
2. 当答案路由到 child 时，系统应该从保存的暂停状态中恢复 child agent_loop 并继续运行，父 loop 保持冻结。
3. 当 child resume 后跑到 `completed`（非再次 paused）时，child 的最终 output 应作为 `ToolResult` 返回给父，父从暂停点继续 agent_loop。
4. 当 child resume 后再次触发 AskUserQuestion 时，应继续走同样的 pause 冒泡逻辑（child 可以多轮问答）。

### 需求 4 — UI 标注

**用户故事：** 作为使用前端的用户，我希望看到问题是哪个子智能体问的，以便理解上下文。

#### 验收标准

1. 当前端渲染 AskUserQuestion 卡片且来源是 child 时，卡片应显示来源子智能体的 `description`（例如"子智能体「检查订单数据」在等待你的回答"）。
2. 当来源是 root loop 时，卡片保持现有样式（无额外标注），确保向后兼容。
3. 流式通道（Socket.IO）和历史加载（REST）渲染出的卡片样式必须一致。
