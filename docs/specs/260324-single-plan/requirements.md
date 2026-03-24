# 需求文档

## 简介

将规划模式从双方案（`plans` 列表）改为单方案（顶层 `steps`）格式。此前双方案的设计目的是区分"技能驱动方案"和"自主规划方案"，但随着技能系统简化（编排技能/原子技能的区分已移除），两套方案的区分理由不再成立。改为单方案以简化系统，同时保留技能优先的规划策略。

## 需求

### 需求 1 - PLAN.yaml 格式简化

**用户故事：** 作为 agent 使用者，我想要规划模式只输出一套方案，以便减少选择负担并加快规划流程。

#### 验收标准

1. 规划模式生成的 PLAN.yaml 只使用顶层 `steps` 格式，不再包含 `plans` 列表字段
2. PLAN.yaml 校验逻辑（`validate_plan_yaml`）移除对 `plans` 列表格式的支持，仅接受顶层 `steps`
3. 系统提示词（`PLANNING_MODE_CONSTRAINT`）改为要求生成单方案，但仍要求优先搜索和使用技能

### 需求 2 - 后端 plan_index 机制移除

**用户故事：** 作为开发者，我想要移除不再使用的 `plan_index` 参数和方案选择逻辑，以便降低代码复杂度。

#### 验收标准

1. `Engine.exit_planning_mode()` 移除 `plan_index` 参数及 `plans` 列表到单方案的转换逻辑
2. `_extract_execution_steps()` 移除 `plan_index` 参数及 `plans` 列表的分支处理
3. `TaskTracker.load_from_plan_yaml()` 移除 `plan_index` 参数
4. `_extract_plan_options()` 函数移除（不再需要提取多方案选项）
5. `ExitPlanMode` 工具返回值移除 `plans` 数组，只返回 `status` 和 `plan` 内容

### 需求 3 - 前端 variant 选择器清理

**用户故事：** 作为前端开发者，我想要移除多方案切换 UI 代码，以便简化组件逻辑。

#### 验收标准

1. `PlanVariant` 类型定义移除或简化（不再需要 `variants` 数组）
2. `parsePlanTree()` 只返回单个方案的解析结果（不再返回 `PlanVariant[]` 数组）
3. `PlanTree.tsx` 移除 variant 选择器按钮和切换逻辑
4. `parse-plan-messages.ts` 移除对 `data.plans` 数组的处理

### 需求 4 - 测试更新

**用户故事：** 作为开发者，我想要测试用例反映新的单方案格式，以便确保回归正确性。

#### 验收标准

1. 移除或更新 `test_exit_plan_mode_returns_plan_options` 测试（不再测试多方案返回）
2. 现有单方案格式的测试继续通过
