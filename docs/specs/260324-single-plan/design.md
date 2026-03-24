# 技术设计：规划模式单方案格式

## 架构概览

本次变更将规划模式从双方案（`plans` 列表）改为单方案（顶层 `steps`）格式，涉及后端提示词、YAML 校验、方案选择逻辑，以及前端 variant 选择器的清理。

变更范围清晰，无新增依赖，纯减法重构。项目尚未发布，无需考虑旧数据向后兼容。

## 需要修改的文件清单

### 后端（3 个文件）

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| `core/src/blade_agent/core/executor/tools.py` | 修改 | 提示词改为单方案；`_format_plan_parse_feedback()` 错误提示移除 `plans` 引用；删除 `_extract_plan_options()`；简化 `ExitPlanMode` 返回值 |
| `core/src/blade_agent/core/executor/tasks.py` | 修改 | `validate_plan_yaml()` 移除 `plans` 分支；`_extract_execution_steps()` 移除 `plan_index` 和 `plans` 分支 |
| `core/src/blade_agent/core/engine.py` | 修改 | `exit_planning_mode()` 移除 `plan_index` 参数和 `plans` 转换逻辑 |

### 前端（6 个文件）

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| `web/packages/core/src/components/plan/types.ts` | 修改 | 移除 `PlanVariant` 接口；`PlanData.variants` 改为 `plan: { root: PlanNode; notes: string[] } \| null` |
| `web/packages/core/src/components/plan/parse-plan-tree.ts` | 修改 | 返回类型从 `PlanVariant[]` 改为 `{ root: PlanNode; notes: string[] } \| null` |
| `web/packages/core/src/components/plan/parse-plan-messages.ts` | 修改 | 适配 `parsePlanTree` 新返回类型，`variants` 改为 `plan` |
| `web/packages/core/src/components/plan/phases/PlanTree.tsx` | 修改 | 移除 variant 选择器；props 从 `variants: PlanVariant[]` 改为 `root: PlanNode; notes: string[]` |
| `web/packages/core/src/components/plan/PlanVisualization.tsx` | 修改 | `data.variants` 引用改为 `data.plan`；Phase 3 判断逻辑适配 |
| `web/packages/core/src/components/plan/PlanSummaryCard.tsx` | 修改 | `data.variants` 引用改为 `data.plan`；`countPlanSteps` 适配新类型 |
| `web/packages/core/src/components/plan/index.ts` | 修改 | 移除 `PlanVariant` 导出 |

### 测试（1 个文件）

| 文件 | 变更类型 | 说明 |
|------|---------|------|
| `tests/test_planning_mode.py` | 修改 | 删除 `test_exit_plan_mode_returns_plan_options`；更新 `ExitPlanMode` 返回值断言 |

## 详细设计

### 1. 提示词变更（`tools.py` PLANNING_MODE_CONSTRAINT）

**Before:**
```
- 制定两个方案，并都写入 PLAN.yaml 的 `plans` 列表中：
  - 方案 A：技能驱动方案，基于搜索到的技能拆解到尽量具体的步骤
  - 方案 B：自主规划方案，基于你自身理解，不受已有技能结构限制
```

**After:**
```
- 基于搜索到的技能制定一个方案，优先使用已有技能拆解步骤
- 将方案写入 PLAN.yaml 的顶层 `steps` 字段
```

PLAN.yaml 示例同步更新，移除 `plans` 列表结构，只保留顶层 `steps`。YAML 格式说明中移除 `plans` 相关字段描述。

阶段 3 从"两个方案都完成后"改为"方案完成后"。

### 2. 模型反馈路径（`tools.py` _format_plan_parse_feedback）

错误提示中 `"顶层必须包含非空 steps，或包含带非空 steps 的 plans 列表"` 改为 `"顶层必须包含非空 steps"`，确保与提示词一致，避免模型收到矛盾指导。

### 3. YAML 校验（`tasks.py` validate_plan_yaml）

移除 `if "plans" in data:` 整个分支（约 25 行），以及 `"steps" not in data and "plans" not in data` 的条件判断改为 `"steps" not in data`。

### 4. 步骤提取（`tasks.py` _extract_execution_steps）

移除 `plan_index` 参数和 `plans` 列表的 fallback 逻辑，简化为：

```python
def _extract_execution_steps(data: dict[str, Any]) -> list[dict[str, Any]] | None:
    steps = data.get("steps")
    return steps if isinstance(steps, list) else None
```

### 5. Engine 退出规划模式（`engine.py` exit_planning_mode）

- 移除 `plan_index` 参数
- 移除 `plans` 列表到单方案的转换逻辑（L276-L308 的 try/except 块）
- 调用点（TUI `app.py:660`、Server `socketio_handlers.py:95`）无需改动（它们本来就没传 `plan_index`）

### 6. ExitPlanMode 工具（`tools.py`）

- 删除 `_extract_plan_options()` 函数
- `exit_plan_mode_impl` 返回值移除 `plans` 字段，只保留 `status` 和 `plan`

### 7. 前端类型（`types.ts`）

移除 `PlanVariant` 接口。`PlanData` 中 `variants: PlanVariant[]` 替换为：

```typescript
plan: { root: PlanNode; notes: string[] } | null
```

同步移除 `index.ts` 中的 `PlanVariant` 导出。

### 8. 前端解析（`parse-plan-tree.ts`）

返回类型从 `PlanVariant[]` 改为 `{ root: PlanNode; notes: string[] } | null`，移除硬编码的 `name: "标准方案"`。

注意：`objective` 仍并入 `notes` 数组（保持现有行为），确保计划目标在 UI 中继续显示。

### 9. 前端组件（`PlanTree.tsx`）

Props 从 `variants: PlanVariant[]` 改为 `root: PlanNode; notes: string[]`。移除：
- `activeVariant` state
- `clampedIndex` 计算
- variant 选择器按钮 DOM（L58-L78）

### 10. 前端联动组件

**PlanVisualization.tsx:**
- `getLatestPhaseIndex()`: `data.variants.length > 0` → `data.plan != null`
- Phase 3 渲染: `data.variants.length > 0` → `data.plan != null`，传递 `root={data.plan.root} notes={data.plan.notes}` 给 PlanTree
- Phase indicator 中的 `tabHasData` 条件同步适配

**PlanSummaryCard.tsx:**
- `getSummaryState()`: `data.variants.length > 0` → `data.plan != null`
- `countPlanSteps()`: 参数从 `variants` 改为接收 `plan: { root: PlanNode } | null`

### 11. 前端消息解析（`parse-plan-messages.ts`）

`parsePlanTree()` 返回值适配：`variants` 字段改为 `plan` 字段。

## 测试策略

- 删除 `test_exit_plan_mode_returns_plan_options`（不再有多方案）
- 更新 `ExitPlanMode` 单方案测试的断言（移除 `plans` 字段检查）
- 现有 `validate_plan_yaml` 单方案测试应继续通过
- 前端：TypeScript 编译通过 + 手动验证 PlanTree 渲染

## Codex 审查结论整合

以下为 Codex 审查发现及处理方式：

| 编号 | 问题 | 处理 |
|------|------|------|
| AD-1 [阻塞] | `_format_plan_parse_feedback()` 错误提示仍引用 `plans` | 已纳入设计第 2 节 |
| AD-3 [中] | 文件影响面遗漏 PlanVisualization/PlanSummaryCard/index.ts | 已补充到文件清单和第 10 节 |
| EC-3 [中] | `objective` 展示契约未明确 | 已在第 8 节明确保持现有行为 |
| AD-2 [高] | 前后端双 schema 解析器 | 既有设计问题，不在本次范围 |
| EC-1/CR-1 [高] | 旧会话历史兼容 | 项目未发布，无需向后兼容 |
| CR-2 [中] | `PlanVariant` 导出 breaking change | 项目未发布，直接移除 |

## 安全考虑

无新增安全风险。纯减法重构，不涉及认证、网络或数据持久化变更。
