# 实施计划

## 第一阶段：两层对话历史基础设施

- [ ] 1. 定义 Entry Pydantic 模型
  - 在 `core/src/blade_agent/core/` 下新建 `entries.py`
  - 定义 `MessageEntry`, `PlanningEnterEntry`, `PlanningExitEntry`, `PlanningSummaryEntry`, `ArtifactEntry`, `CompactionEntry`, `RewindMarkerEntry`
  - 定义 `Entry` discriminated union 类型
  - 实现 JSONL 序列化/反序列化工具函数，含旧格式兼容
  - _需求：4_

- [ ] 2. 重构 ConversationLog 使用 Entry 模型
  - 修改 `session.py` 中的 `ConversationLog`
  - `append_message()` 改为 `append(entry: Entry)`，同时保留旧签名兼容
  - 实现 `build_llm_context()` 替代 `build_context()`（含规划区间跳过逻辑）
  - 实现 `build_ui_context()` 返回所有 UI 可见条目
  - _需求：4_

- [ ] 3. 适配现有调用方
  - `engine.py` 中 `chat()` 和 `get_messages()` 适配新 API
  - `agent_loop.py` 中消息追加适配
  - `fork.py` 中子循环消息适配
  - 确保现有测试通过
  - _需求：4_

## 第二阶段：技能搜索工具提取

- [ ] 4. 提取 `make_skill_search_tools()` 工厂函数
  - 从 `planner/planner.py` 中提取 `search_skills` 和 `get_skill_content` 的 impl
  - 在 `executor/tools.py` 中新建 `make_skill_search_tools(registry)` 函数
  - `planner/planner.py` 中的 `generate_plan()` 改为调用共享的工厂函数
  - _需求：5_

## 第三阶段：规划模式核心

- [ ] 5. Engine 模式管理
  - 新增 `_session_modes` 字典
  - 实现 `enter_planning_mode(session_id)`：设置 mode、追加 PlanningEnterEntry、emit 事件
  - 实现 `exit_planning_mode(session_id)`：读取 PLAN.md、同步任务、压缩规划区间、追加 PlanningExitEntry + PlanningSummaryEntry、emit 事件
  - 实现 `get_mode(session_id)` 查询当前模式
  - _需求：1, 2_

- [ ] 6. 规划模式工具集和提示词
  - 新增 `PLANNER_SYSTEM_PROMPT`
  - 实现 `_make_planning_tools()`：skill_search + 受限 builtin（Read、受限 Write、AskUserQuestion）
  - 实现受限 `Write` 包装器（白名单 `PLAN.md` 和 `findings.md`）
  - _需求：1, 6_

- [ ] 7. `chat()` 模式分发
  - 根据 `_session_modes` 选择不同的系统提示词和工具集
  - 规划模式：`PLANNER_SYSTEM_PROMPT` + 规划工具集
  - 执行模式：`EXECUTOR_SYSTEM_PROMPT` + 执行工具集（含 skill_search，不含 plan/sync_plan_task）
  - 更新 `EXECUTOR_SYSTEM_PROMPT` 移除 plan 工具相关引导
  - _需求：1, 5_

## 第四阶段：规划区间压缩

- [ ] 8. 实现规划区间压缩
  - 在 `executor/compaction.py` 中新增 `compact_planning_phase()`
  - 优先拼接 `PLAN.md` + `findings.md`，为空时 fallback LLM 摘要
  - 集成到 `exit_planning_mode()` 流程中
  - _需求：3_

## 第五阶段：任务合并（多次进出规划模式）

- [ ] 9. 实现任务合并逻辑
  - 退出规划模式时，如果 TaskTracker 已有任务 → 复用 `sync_plan_task` 的 LLM 匹配合并逻辑
  - 如果无已有任务 → 直接 `load_from_plan_markdown()` 创建
  - _需求：2_

## 第六阶段：Server 和事件

- [ ] 10. Server 路由和事件
  - 新增 `POST /api/sessions/{id}/planning/enter`
  - 新增 `POST /api/sessions/{id}/planning/exit`
  - 新增 `GET /api/sessions/{id}/mode`
  - Socket.IO 转发 `planning:enter` 和 `planning:exit` 事件
  - _需求：1_

## 第七阶段：清理

- [ ] 11. 清理旧代码
  - 删除 `plan` 和 `sync_plan_task` 相关代码
  - 清理 `engine.py` 中 `chat()` 不再组装 plan/sync 工具
  - _需求：1, 2_

- [ ] 12. 测试
  - Entry 模型单元测试（序列化、反序列化）
  - `build_llm_context()` 过滤逻辑测试
  - 受限 Write 白名单测试
  - 模式切换集成测试
  - 任务合并集成测试
  - _需求：1-6_
