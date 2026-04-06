# 实施计划

- [x] 1. 引入 `done_when` 字段支持
  - 修改 `host/src/blade_agent/host/orchestrator/tasks.py`：`validate_plan_yaml()` 增加 `done_when` 可选字段校验（`list[str]`，每条非空）
  - 修改 `host/src/blade_agent/host/orchestrator/prompt.py`：`PLANNING_MODE_CONSTRAINT` 增加 `done_when` 字段规范和叶子节点示例
  - _需求：需求 1_

- [x] 2. 重写 `PlanProgressTracker`：队列化 + conversation 复用 + 状态校验
  - 重写 `host/src/blade_agent/host/orchestrator/plan_progress.py`：
    - 新增 `_UpdateRequest` dataclass（conversation 快照、loop_name、trigger_tool）
    - 替换 `_pending_task` + `asyncio.Lock` 为 `asyncio.Queue` + 单 worker
    - `start()` 方法启动 worker，幂等（重复调用不创建多 worker）
    - `schedule_update()` 改为入队，接收 conversation + loop_name + trigger_tool
    - `_worker()` 实现同 loop burst 合并、跨 loop 不合并
    - `_process()` 复用 conversation 快照调用 LLM（替换 system prompt，跳过原 system，末尾追加判断指令）
    - `finalize()` 接收 conversation 参数，发送毒丸 → 等 worker 结束 → final pass
    - `_file_lock` 保护读-改-写
    - 新增 `_build_tracker_prompt(plan_text, is_sub_agent, loop_name)` 方法，嵌入 PLAN.yaml + done_when 规则 + 子智能体提示
    - `_VALID_TRANSITIONS` 状态转换表（done→running 允许但 warning）
    - `_apply_updates()` 增加转换校验
    - `_propagate_parent_done()` 检查父节点 done_when，有则跳过自动传播
    - `_persist_status_update()` 增加 trigger_tool 和 source_loop 字段，loop_name 始终 "root"
  - _需求：需求 2、5、6_

- [x] 3. 修改 `agent_loop` 触发逻辑和 finalize 守卫
  - 修改 `core/src/blade_agent/core/runtime/loop.py`：
    - 将 plan tracker 触发点移到 `_append_entry(conversation, tool_message, on_entry)` 之后
    - 触发条件改为基于 `tool_result.metadata.get("workspace_changed")`
    - `schedule_update()` 传入 `conversation=list(conversation)`, `loop_name=context.loop_name`, `trigger_tool=...`
    - 移除 `should_trigger()` 调用（判断内联）
    - finally 块中 finalize 加 `context.loop_name == "root"` 守卫，传入 `conversation=list(conversation)`
  - _需求：需求 3、4_

- [x] 4. 子智能体共享 tracker（ForkToolProvider 构造函数注入）
  - 修改 `host/src/blade_agent/host/tool_host/fork.py`：
    - `ForkToolProvider.__init__()` 增加 `get_plan_tracker: Callable` 参数
    - `ForkRequest` 增加 `plan_progress_tracker` 字段
    - `call_tool()` 中将 `get_plan_tracker()` 结果放入 ForkRequest
  - 修改 `host/src/blade_agent/host/_engine_helpers.py`：
    - `spawn_fork_agent()` 从 request 取出 tracker 传给 `agent_loop()`
  - 修改 `host/src/blade_agent/host/engine.py`：
    - ForkToolProvider 注册时传入 `get_plan_tracker` getter
    - Engine 增加 `_current_plan_tracker` 属性和 getter 方法
  - 修改 `host/src/blade_agent/host/orchestrator/chat.py`：
    - 创建 tracker 后调用 `start()`
    - 将 tracker 设置到 Engine 以便 ForkToolProvider 获取
  - _需求：需求 4_

- [x] 5. Edit PLAN.yaml 校验
  - 修改 `host/src/blade_agent/host/tool_host/file_ops.py`：
    - Edit 分支中，如果目标文件是 PLAN.yaml，edit 完成后调用 `validate_plan_yaml()` 校验结构
    - 校验失败时回滚 edit 并返回错误
    - 不调用 `assign_step_ids()`（保持 ID 稳定）
  - _需求：需求 7_

- [x] 6. 补充测试
  - 状态转换校验测试（合法转换、非法回退拦截、done→running 允许）
  - 父节点传播测试（含 done_when 的父节点不自动传播）
  - burst 合并测试（同 loop 合并、跨 loop 不合并）
  - done_when 字段校验测试
  - finalize 接收 conversation 参数测试
  - 现有测试回归
  - _需求：需求 1-7_
