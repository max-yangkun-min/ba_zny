# 实施计划

- [x] 1. tools.py: TaskOutput/TaskStop 改名为 BgTaskOutput/BgTaskStop
  - 工具定义 name 字段
  - tool_impls dict key
  - 函数注释
  - _需求：需求 3_

- [x] 2. fork.py: Agent 工具参数重构
  - tool_def parameters 改为 description(必填) + prompt(必填) + skill_id(可选)
  - tool_def description 更新
  - fork_impl 内部变量 task → prompt
  - fork_loop_name 生成适配空 skill_id
  - _需求：需求 1_

- [x] 3. fork.py: 子智能体工具集重构
  - 添加 make_skill_search_tools 导入和调用
  - Bash 工具只取 Bash 本身，排除 BgTaskOutput/BgTaskStop
  - 移除 task_defs（TaskCreate/TaskUpdate/TaskList）注册
  - 保留 AskUserQuestion 排除
  - 保留 skill_tool_tools（ListSkillTools/RunSkillTool）
  - _需求：需求 2_

- [x] 4. fork.py: skill_id 可选逻辑
  - 无 skill_id 时跳过 skill 解析、MCP 连接、SKILL.md 注入
  - 无 skill_id 时 child_messages 只含 summary_msg（无 synthetic Read）
  - _build_summary_message 适配可选 skill_id 和 prompt 参数名
  - _需求：需求 1_

- [x] 5. fork.py: 事件改名 skill:* → agent:*
  - emit skill:start → agent:start, skill:end → agent:end
  - payload 加 description 字段，task → prompt
  - _需求：需求 4_

- [x] 6. TUI/Web/Pi-prototype 事件名同步
  - tui/app.py: skill:start/end → agent:start/end, 显示 description
  - tui/event_bridge.py: TaskOutput → BgTaskOutput, TaskStop → BgTaskStop
  - web/socket.ts: skill:start/end → agent:start/end, 更新类型
  - web/ToolCallBlock.tsx: TaskOutput → BgTaskOutput, TaskStop → BgTaskStop
  - pi-prototype/bridge.ts: 事件映射更新
  - pi-prototype tests: 事件名更新
  - _需求：需求 3, 需求 4_
