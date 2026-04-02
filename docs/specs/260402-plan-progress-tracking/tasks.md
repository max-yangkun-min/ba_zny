# 实施计划

- [x] 1. PLAN.yaml schema 扩展：`id` 自动生成 + `status` 字段验证
  - `assign_step_ids()` 函数：DFS 遍历生成层级编号
  - `validate_plan_yaml()` 新增 `status` 可选字段验证（枚举值）
  - Write PLAN.yaml 后处理：validate → assign_step_ids → 写入
  - _需求：需求 1, 需求 5_

- [x] 2. Fast Model 配置：`EngineConfig` 扩展
  - 新增 `FAST_MODEL` / `FAST_BASE_URL` / `FAST_API_KEY` 环境变量
  - `fast_profile()` 方法：返回 fast LLMProfile，fallback 到主 profile
  - _需求：需求 3_

- [x] 3. `PlanProgressTracker` 核心模块
  - 新建 `core/src/blade_agent/core/executor/plan_progress.py`
  - `should_trigger()`: 优先工具每次触发，其它工具累计 3 次
  - `_call_llm()`: tool calling 模式调用 LLM，定义 `update_plan_status` ToolDef
  - `update_status()`: LLM 判断 → 回写 PLAN.yaml → 发送事件（asyncio.Lock 串行化）
  - `finalize()`: 对话结束最终判断
  - `schedule_update()`: 非阻塞调度
  - _需求：需求 2, 需求 3_

- [x] 4. agent_loop 集成 + Engine 生命周期
  - `agent_loop()` 新增 `plan_tracker` 参数
  - PostToolUse 后调用 `plan_tracker.schedule_update()`
  - try/finally 中调用 `plan_tracker.finalize()`
  - `Engine.chat()` 中创建 PlanProgressTracker 并传入
  - _需求：需求 2_

- [x] 5. 前端：PlanNode 类型 + 解析器更新
  - `types.ts`: PlanNode 新增 `status` 字段
  - `parse-plan-tree.ts`: 解析 YAML 中的 `id` 和 `status` 字段
  - _需求：需求 1, 需求 4_

- [x] 6. 前端：Socket 事件 + PlanVisualization 状态渲染
  - `socket.ts`: 新增 `plan:status:update` 事件处理器
  - `PlanTree.tsx`: 节点状态指示器（pending/running/done/failed 图标+颜色+动画）
  - 流式/历史一致性验证
  - _需求：需求 4, 需求 5_

- [x] 7. 单元测试
  - `should_trigger()` 触发逻辑
  - `assign_step_ids()` 层级编号 + 幂等性
  - `validate_plan_yaml()` status 字段验证
  - _需求：需求 1, 需求 2_
