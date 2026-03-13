# 规划模式状态机 UI 完善 — TPRD

## 技术方案概述

通过分析 messages 中的 tool_calls 来检测规划模式的各种状态，在 PlanVisualization 组件中新增覆盖层和状态指示器。无需修改后端。

## 核心发现

- 后端已经在 `chat:end` 事件中发送 `pause_tool` 字段，且 `session:status` 事件已正确更新为 `waiting_for_input`
- 前端可以通过检查 messages 中的 tool_calls + sessionStatus 来判断当前等待类型
- `AskUserQuestionBlock` 组件可直接复用

## 需要修改的文件

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `web/.../plan/types.ts` | 扩展 | PlanData 新增 askQuestions, readFiles, hasExitPlanMode |
| `web/.../plan/parse-plan-messages.ts` | 扩展 | 提取 AskUserQuestion/Read/ExitPlanMode 数据 |
| `web/.../plan/PlanVisualization.tsx` | 扩展 | 新增覆盖层、确认面板、状态指示器 |
| `web/.../chat/MessageList.tsx` | 扩展 | 传递 onAnswer/sessionStatus/onConfirmPlan 到 PlanVisualization |
| `web/.../chat/ChatView.tsx` | 扩展 | 创建 onConfirmPlan 回调 |

## 状态检测机制

从 messages 的 tool_calls 检测，无需修改 socket/store：

- **AskUserQuestion**: 最后一条 assistant 消息包含 `name="AskUserQuestion"` 且 `status="done"` 的 tool_call，同时 `sessionStatus="waiting_for_input"`
- **ExitPlanMode**: 最后一条 assistant 消息包含 `name="ExitPlanMode"` 且 `status="done"` 的 tool_call，同时 `sessionStatus="waiting_for_input"`
- **Read**: 任意 assistant 消息包含 `name="Read"` 的 tool_call，从 arguments 提取 file_path
- **错误/中断**: 通过 `sessionStatus` prop 判断 ("failed" / "interrupted")

## ExitPlanMode 确认交互流

- 用户选"开始执行" → `send("计划已确认，开始执行", "executing")` → 后端 `exit_planning_mode()` → 发 `planning:exit` 事件
- 用户输入修改意见 → `send(text, "planning")` → 后端继续规划循环
