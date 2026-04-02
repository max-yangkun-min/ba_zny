# 方案审查结论

## 1. 发现问题（已修复）

- [x] 执行模式下 `Agent` 分支绕过了 `_execute_tool`，导致 `plan_tracker.should_trigger()` 与 `schedule_update()` 无法被触发，`PLAN.yaml` 进度无法感知 `Agent` 执行。  
  - 已修复：`core/src/blade_agent/core/executor/agent_loop.py` 中 `fork` 并行路径改为复用 `_execute_tool(..., plan_tracker)` 调用 `Agent`，保留原有 `_tool_call_id` 注入。

- [x] 执行循环异常时 `agent_loop` 外层不执行 `plan_tracker.finalize()`，会导致最终状态更新丢失。  
  - 已修复：`core/src/blade_agent/core/engine.py` 中调用 `agent_loop` 的 `try/except` 增加异常兜底，异常分支在重新抛出前执行 `plan_tracker.finalize()`。

## 2. 发现问题（未修复）

- [ ] 前端仅接收 `plan:status:update` 的 `plan_yaml` 全量字符串并重写最近一次 `Write` 调用参数，未在当前层做增量状态应用；若未来前端将直接依赖 `statuses` 映射，当前会话逻辑需补齐消费路径。  
  - 现有实现可工作，但存在数据通道割裂风险，建议后续确认是否将计划可视化改为直接订阅 `plan:status:update` 映射而非仅改写历史参数。

- [ ] `PlanProgressTracker` 并发更新策略以 `create_task` + 共享 `Lock` 串行化磁盘写，但没有显式队列；在极端高频场景下仍会累积短期挂起任务。  
  - 可接受风险：当前 `Plan.yaml` 与 LLM 更新频率较低，未引入 N+1 或明显内存泄漏迹象，待压测后再评估。

## 3. 安全与性能核查

- 未发现明显的输入注入、命令注入或 XSS 直传路径新增点。  
- 未见明显会导致数据库 N+1、SQL 注入或未释放对象的高危点；本次修改主要在计划文件与 socket 消息更新链路。  
