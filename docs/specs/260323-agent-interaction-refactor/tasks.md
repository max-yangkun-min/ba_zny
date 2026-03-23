# 实施计划

- [x] 1. 删除 TaskManager 全部机制
  - 删除 tasks.py 中的 TaskStatus、Task、TaskTracker 类（保留 validate_plan_yaml 等规划函数）
  - 删除 tools.py 中的 make_task_tools() 和 make_sync_plan_tool()（含 _SYNC_PLAN_SYSTEM 等常量）
  - 删除 engine.py 中的 _task_trackers、_get_task_tracker()、get_tasks() 及所有 task_tracker 引用
  - 简化 _build_plan_summary() 不再依赖 TaskTracker
  - 删除 agent_loop.py 中的 task_tracker 参数、_maybe_inject_reminder() 函数、reminder 注入逻辑
  - 删除 hooks.py 中 HookContext 的 task_tracker 字段
  - 删除 server/routes/tasks.py 文件，app.py 中移除路由注册
  - 清理 bridge.py 和 sessions.py 中的 task 引用
  - 清理 TUI 中的 task 事件处理
  - 删除或更新相关测试文件
  - _需求：需求 4_

- [x] 2. 技能系统简化
  - 删除 skill_registry.py 中的 SkillType 枚举、SkillMeta.type/context 字段、Command/Skill 别名
  - 修改 _extract_skill_meta_from_content() 返回二元组 (name, description)
  - 修改 _scan() 不再设置类型
  - 修改 search() 删除 max_commands/max_skills，统一返回 top_k 结果
  - 修改 tools.py SearchSkills 返回格式（删除 type/context）和描述文本
  - 更新系统提示词（EXECUTOR_SYSTEM_PROMPT、PLANNING_MODE_CONSTRAINT）删除 Command/Skill 区分
  - 更新相关测试
  - _需求：需求 3_

- [x] 3. 新增 FinishTask 工具
  - 在 tools.py 中新增 make_finish_task_tool() 函数
  - FinishTask 加入 agent_loop.py 的 _PAUSE_TOOLS
  - summary 空字符串校验和长度限制
  - _需求：需求 2_

- [x] 4. 修改 agent_loop 支持 require_tool_exit 模式
  - 新增 require_tool_exit 参数
  - require_tool_exit=True 时纯文本不退出
  - 新增连续纯文本安全限制（_MAX_CONSECUTIVE_TEXT_TURNS = 3）
  - _需求：需求 2.6_

- [x] 5. 子智能体 AskUserQuestion 阻塞式实现
  - fork.py: 移除 _FILTERED_TOOLS 中的 AskUserQuestion
  - fork.py: 实现重试循环（while loop），处理 AskUserQuestion pause 和 FinishTask exit
  - fork.py: 通过 asyncio.Future + pending_questions 字典等待用户响应
  - fork.py: asyncio.Lock 串行化并发问题
  - engine.py: 新增 _pending_agent_questions 字典和 answer_agent_question() 方法
  - make_fork_impl() 接收 pending_questions 引用
  - _需求：需求 1, 需求 2_

- [x] 6. 更新子智能体系统提示词
  - CHILD_SYSTEM_PROMPT: 添加 FinishTask 要求、总结格式、AskUserQuestion 说明
  - CHILD_GENERIC_SYSTEM_PROMPT: 同上
  - 删除"不要中断"的限制
  - _需求：需求 1, 需求 2_

- [x] 7. 修复测试并验证
  - 运行 uv run pytest 确认全部通过
  - 运行 uv run ruff check 确认无 lint 错误
  - _需求：全部_
