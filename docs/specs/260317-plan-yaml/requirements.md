# 需求文档

## 简介

将规划模式的计划文件从自然语言 Markdown（PLAN.md）改为结构化 YAML（plan.yaml），使计划内容可被精确解析，支持任意深度嵌套。

## 需求

### 需求 1 - YAML 计划文件格式

**用户故事：** 作为系统开发者，我想要计划文件使用结构化 YAML 格式，以便后端和前端能精确解析任意层级的计划结构。

#### 验收标准

1. 规划模式下，LLM 将计划写入 `plan.yaml`（而非 `PLAN.md`）
2. YAML 文件包含以下顶层字段：`title`（必填）、`objective`（必填）、`steps`（必填）、`notes`（可选）
3. `steps` 为递归树结构，每个节点包含 `label`（必填）、`skill`（条件必填）、`children`（可选）
4. 非叶子节点（有 children 的节点）必须包含 `skill` 字段
5. 叶子节点（无 children 的节点）不要求 `skill` 字段

### 需求 2 - 写入时校验

**用户故事：** 作为系统开发者，我想要在写入 plan.yaml 时进行格式校验，以便 LLM 在第一时间发现并修正格式错误。

#### 验收标准

1. 当 LLM 调用 Write 工具写入 plan.yaml 时，系统对内容进行 YAML 解析和结构校验
2. 如果 YAML 语法不合法，拒绝写入并返回错误信息，文件内容不变
3. 如果缺少必填字段（title、objective、steps），拒绝写入并返回错误信息
4. 如果非叶子节点缺少 skill 字段，拒绝写入并返回错误信息
5. 校验通过后正常写入文件，并返回解析反馈（任务步骤数量、结构摘要）

### 需求 3 - 后端解析替换

**用户故事：** 作为系统开发者，我想要后端使用 YAML 解析器替代 Markdown 正则解析，以便正确解析任意深度的计划树。

#### 验收标准

1. `TaskTracker` 提供 `load_from_plan_yaml(yaml_str)` 方法，将 YAML 内容解析为 Task 对象列表
2. Task 的 `number` 字段从位置自动推导（如 `1`、`1.1`、`1.1.2`）
3. Task 的依赖关系从树结构自动推导（兄弟顺序依赖 + 子节点依赖父节点）
4. 删除旧的 Markdown 解析逻辑（`load_from_plan_markdown` 及相关正则和辅助函数）

### 需求 4 - 前端解析替换

**用户故事：** 作为系统开发者，我想要前端使用 YAML 解析器替代 Markdown 正则解析，以便 PlanVisualization 正确渲染任意深度的计划树。

#### 验收标准

1. `parsePlanTree` 接收 YAML 字符串，解析为 PlanNode 树
2. `parsePlanMessages` 从 Write 工具调用中匹配 `plan.yaml`（而非 `PLAN.md`）
3. PlanNode/PlanVariant 类型结构保持不变，PlanVisualization 组件无需修改
4. 删除旧的 Markdown 解析逻辑

### 需求 5 - 提示词与流程更新

**用户故事：** 作为系统开发者，我想要规划模式的提示词引导 LLM 输出正确的 YAML 格式，以便计划文件能通过校验。

#### 验收标准

1. `PLANNING_MODE_CONSTRAINT` 提示词描述 YAML 格式规范和示例
2. `PLANNING_WRITE_ALLOWLIST` 从 `PLAN.md` 改为 `plan.yaml`
3. `ExitPlanMode` 工具读取 `plan.yaml` 而非 `PLAN.md`
4. `exit_planning_mode`（Engine）读取 `plan.yaml` 并调用 YAML 解析
