# 技术设计

## 架构概览

将规划模式的计划文件从 Markdown (PLAN.md) 迁移为 YAML (plan.yaml)。核心变更集中在解析层，上层（TaskTracker 数据模型、PlanVisualization 组件）保持不变。

```mermaid
graph TD
    LLM -->|Write plan.yaml| Validator
    Validator -->|校验失败| LLM
    Validator -->|校验通过| FileSystem[plan.yaml]
    FileSystem --> PythonParser[YAML Parser - Python]
    FileSystem --> TSParser[YAML Parser - TypeScript]
    PythonParser --> TaskTracker
    TSParser --> PlanNode[PlanNode Tree]
    PlanNode --> PlanVisualization
```

## YAML Schema

```yaml
title: string       # 必填，strip 后非空
objective: string   # 必填，strip 后非空
steps:              # 必填，非空列表
  - label: string   # 必填，strip 后非空
    skill: string   # 非叶子节点必填（strip 后非空），叶子节点可选
    children:       # 可选，有 children 则为非叶子节点
      - label: string
        skill: string
        children: [...]
notes:              # 可选
  - string
```

**字段约束：**
- 所有字符串字段 strip 后必须非空（`""` 和 `"   "` 均不合法）
- `steps` 必须是非空列表（空列表等同于无计划，拒绝写入）
- `children: []`（空列表）视为叶子节点，等价于无 children 字段
- 每个 step 必须是 dict（`steps: [1, true, null]` 不合法）
- 非预期字段忽略（不报错），避免 LLM 因添加注释字段导致校验失败
- 只接受单文档 YAML，不支持多文档（`---` 分隔）或锚点/别名

## 校验规则

写入 plan.yaml 时执行以下校验，任何一项失败则**拒绝写入**并返回错误信息：

1. **YAML 语法**：`yaml.safe_load` 能否成功解析
2. **顶层结构**：必须是 dict，包含 `title`(str 非空)、`objective`(str 非空)、`steps`(非空 list)
3. **递归校验 steps**：
   - 每个 step 必须是 dict，且有 `label`(str 非空)
   - 有 children（非空 list）的 step 必须有 `skill`(str 非空)
   - `children` 如存在且非空，递归校验
4. **notes 校验**：如存在，必须是 `list[str]`

## 文件变更清单

### 后端

#### 1. `core/src/blade_agent/core/executor/tasks.py`

- **删除**：`_NUMBERED_LINE_RE`、`_HEADING_PREFIX_RE`、`_FENCED_BLOCK_RE` 三个正则
- **删除**：`_first_numbered_segment()`、`_extract_plan_lines()`、`load_from_plan_markdown()`
- **新增**：`validate_plan_yaml(data: Any) -> list[str]`
  - 接收 `yaml.safe_load` 的结果，返回错误消息列表
  - 空列表表示校验通过
  - 由 `restricted_write_impl`、`exit_planning_mode`、`sync_plan_impl` 共用
- **新增**：`load_from_plan_yaml(yaml_str: str) -> list[Task]`
  - 内部调用 `yaml.safe_load` + `validate_plan_yaml`
  - 递归遍历 steps 树，为每个节点生成 Task
  - `number` 从位置推导：根节点从 `1` 开始，子节点 `1.1`、`1.1.1` 等
  - 依赖关系：同级兄弟顺序依赖（后者依赖前者），子节点首项依赖父节点
  - 校验失败抛出 `ValueError`，由调用方处理

#### 2. `core/src/blade_agent/core/executor/tools.py`

- **修改** `PLANNING_MODE_CONSTRAINT`：更新提示词，描述 YAML 格式规范和示例
- **修改** `PLANNING_WRITE_ALLOWLIST`：`{"PLAN.md"}` → `{"plan.yaml"}`
- **修改** `restricted_write_impl`：写入 plan.yaml 时先校验（`yaml.safe_load` + `validate_plan_yaml`），失败则拒绝写入返回错误信息，文件不变
- **修改** `_format_plan_parse_feedback`：改用 `load_from_plan_yaml` 解析
- **修改** `exit_plan_mode_impl`：读取 `plan.yaml` 而非 `PLAN.md`
- **修改** `make_sync_plan_tool`：默认 `plan_path` 改为 `plan.yaml`，调用 `load_from_plan_yaml`，更新错误文案和工具描述

#### 3. `core/src/blade_agent/core/engine.py`

- **修改** `exit_planning_mode`：
  - `PLAN.md` → `plan.yaml`
  - `load_from_plan_markdown` → `load_from_plan_yaml`
  - planning summary 改为结构化摘要（从 YAML 提取 title + steps 概要），而非拼接原始文件文本

#### 4. `core/src/blade_agent/core/executor/fork.py`

- **修改**：第 244-245 行，`PLAN.md` → `plan.yaml`

#### 5. `tui/src/blade_agent/tui/commands.py` 和 `tui/src/blade_agent/tui/app.py`

- **修改**：用户可见文案中的 `PLAN.md` → `plan.yaml`

### 前端

#### 6. `web/packages/core/src/components/plan/parse-plan-tree.ts`

- **删除**：`NUMBERED_LINE_RE`、`HEADING_PREFIX_RE`、`FENCED_BLOCK_RE` 三个正则
- **删除**：`firstNumberedSegment()`、`extractPlanLines()`
- **重写** `parsePlanTree(content: string)`：用 `js-yaml` 解析 YAML，递归遍历 steps 树生成 PlanNode
- `children: []` 视为叶子节点（与后端一致）
- 输出类型 `PlanVariant[]` 不变

#### 7. `web/packages/core/src/components/plan/parse-plan-messages.ts`

- **修改**：匹配 Write 工具调用时，`file_path.endsWith("PLAN.md")` → `file_path.endsWith("plan.yaml")`

#### 8. 前端依赖

- 添加 `js-yaml`（及 `@types/js-yaml`）到 `web/packages/core/package.json`

#### 9. `web/apps/web/src/fixtures/plan-mock.ts`

- **修改**：mock 数据中的 `PLAN.md` 引用和内容改为 `plan.yaml` + YAML 格式

### 测试

#### 10. `tests/test_tasks.py`

- **重写**：所有 `load_from_plan_markdown` 测试改为 `load_from_plan_yaml` + YAML 测试数据
- **新增**：`validate_plan_yaml` 的边界测试（空 steps、空 children、空字符串 skill、非 dict step、notes 类型错误）

#### 11. `tests/test_planning_mode.py`

- 更新所有引用 `PLAN.md` 的测试用例为 `plan.yaml`
- 更新测试数据为 YAML 格式
- 添加校验失败拒绝写入的测试

#### 12. `tests/test_sync_plan.py`

- 更新 `load_from_plan_markdown` 调用为 `load_from_plan_yaml`
- 更新默认 `plan_path` 和测试数据为 YAML 格式

### 清理

#### 13. 删除旧 spec 文档

- `docs/specs/260316-robust-plan-parser/` 目录

## 不变的部分

- `Task` 数据类结构不变
- `TaskTracker` 除解析方法外的所有方法不变
- `PlanNode`、`PlanVariant` 类型不变
- `PlanVisualization` 组件不变
- `extract-plan-messages.ts` 不变
