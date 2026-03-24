# 实施计划

- [x] 1. 后端：提示词 + 模型反馈 + YAML 校验 + 步骤提取
  - `tools.py` PLANNING_MODE_CONSTRAINT 改为单方案
  - `tools.py` `_format_plan_parse_feedback()` 错误提示移除 `plans` 引用
  - `tasks.py` `validate_plan_yaml()` 移除 `plans` 分支
  - `tasks.py` `_extract_execution_steps()` 移除 `plan_index` 和 `plans` 分支
  - _需求：需求 1, 需求 2_

- [x] 2. 后端：Engine + ExitPlanMode 简化
  - `engine.py` `exit_planning_mode()` 移除 `plan_index` 参数和 `plans` 转换逻辑
  - `tools.py` 删除 `_extract_plan_options()`，简化 `exit_plan_mode_impl` 返回值
  - _需求：需求 2_

- [x] 3. 前端：类型定义 + 解析器
  - `types.ts` 移除 `PlanVariant`，`variants` 改为 `plan`
  - `parse-plan-tree.ts` 返回类型改为 `{ root; notes } | null`
  - `parse-plan-messages.ts` 适配新返回类型
  - `index.ts` 移除 `PlanVariant` 导出
  - _需求：需求 3_

- [x] 4. 前端：组件适配
  - `PlanTree.tsx` 移除 variant 选择器，改 props
  - `PlanVisualization.tsx` `data.variants` → `data.plan`
  - `PlanSummaryCard.tsx` `data.variants` → `data.plan`，`countPlanSteps` 适配
  - _需求：需求 3_

- [x] 5. 测试更新
  - 删除 `test_exit_plan_mode_returns_plan_options`
  - 更新 `ExitPlanMode` 单方案测试断言（移除 `plans` 字段）
  - _需求：需求 4_
