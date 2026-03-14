# 技术设计文档

## 架构概览

本次变更涉及 PLAN.md 的格式定义和全链路解析，影响 3 层：

```mermaid
graph TD
    LLM["LLM（规划模式）"] -->|写入| PLAN["PLAN.md（编号列表格式）"]
    PLAN -->|后端解析| TaskTracker["TaskTracker.load_from_plan_markdown()"]
    PLAN -->|前端解析| ParsePlanTree["parsePlanTree()"]
    TaskTracker --> Tasks["Task[] 任务列表"]
    ParsePlanTree --> PlanNode["PlanNode 树"]
    PlanNode --> UI["PlanTree / PlanMindMap"]
```

## 格式规范

### 旧格式（废弃）

```markdown
- [ ] [步骤描述] (技能名称)
    - [ ] [子步骤] (无)
```

### 新格式

```
1. IT环境开通 [[IT环境开通]]
1.1. 账号开通 [[账号开通]]
1.1.1. 收集员工信息
1.1.2. 创建统一认证账号
1.2. 开发环境配置 [[开发环境配置]]
2. 验证环境
```

**语法规则：**
- 编号前缀表示层级：`1` = depth 0, `1.1` = depth 1, `1.1.2` = depth 2
- `[[技能名]]` 表示技能引用（可选）
- 有技能引用 → 可有子步骤
- 无技能引用 → 叶子节点，不再拆分，须为具体行为

## 需要修改的文件清单

| 文件 | 修改内容 |
|------|---------|
| `core/src/blade_agent/core/executor/tasks.py` | 重写 `load_from_plan_markdown()` 解析编号列表 |
| `core/src/blade_agent/core/executor/tools.py` | 更新 `PLANNING_MODE_CONSTRAINT` 提示词 |
| `web/packages/core/src/components/plan/parse-plan-tree.ts` | 重写 `parsePlanTree()` 解析编号列表 |
| `web/apps/web/src/fixtures/plan-mock.ts` | 更新 mock 数据为新格式 |
| `tests/test_tasks.py` | 更新全部测试用例为新格式 |
| `tests/test_sync_plan.py` | 更新全部测试用例为新格式 |

## 各模块设计

### 1. 后端解析器 (`tasks.py`)

**核心逻辑：**
- 正则：`r"^(\d+(?:\.\d+)*)\.\s+(.+)$"` 匹配编号行
- 层级推导：`depth = number_prefix.count(".")` —— `"1"` → 0, `"1.1"` → 1
- 父子关系：`"1.1.2".rsplit(".", 1)[0]` → `"1.1"` 查 `prefix_to_tid` 字典
- 技能提取：`re.findall(r"\[\[([^\]]+)\]\]", content)` 提取 `[[...]]`
- 依赖推导逻辑不变：同级顺序依赖，首子依赖父

**与旧版的区别：**
- 移除 `- [ ]` 匹配和缩进计算
- 用编号前缀的 `prefix_to_tid` 字典替代缩进栈 `parent_stack`
- 不再支持 `(技能名)` 格式，统一用 `[[技能名]]`

### 2. LLM 提示词 (`tools.py`)

更新 `PLANNING_MODE_CONSTRAINT` 中阶段 2 的格式说明：
- 展示编号列表格式示例
- 说明 `[[技能名]]` 语法
- 说明叶子节点规则

### 3. 前端解析器 (`parse-plan-tree.ts`)

**核心逻辑：**
- 同样的正则匹配编号行
- `depth = numberPrefix.split(".").length - 1`
- 用 `prefixToNode` Map 通过 `lastIndexOf(".")` 找父节点
- 提取 `[[...]]` 作为 `skillRef`
- `### 说明` 部分解析逻辑不变

### 4. UI 组件

`PlanTree.tsx` 和 `PlanMindMap.tsx` **无需修改**——它们只消费 `PlanNode` 树结构，不关心解析格式。`PlanNode.skillRef` 的语义不变。

## 测试策略

- 更新 `test_tasks.py` 中 6 个测试用例的 plan_md 字符串为编号格式
- 更新 `test_sync_plan.py` 中 5 个测试用例的 plan_md 字符串为编号格式
- 验证所有断言逻辑不变（task ID、依赖关系、状态管理）
- 运行 `uv run pytest` 确保全部通过
- 运行 `cd web && pnpm typecheck` 确保前端类型正确

## 已知限制

- `prev_at_depth` 跨分支不清理：`2.1` 的首子会依赖上一分支 `1.x` 的最后子节点（与旧实现行为一致，不改变）
- 跳级编号（如只有 `1.1.1` 没有 `1.1`）：后端当无父任务处理，前端挂到根节点。解析器宽松处理，不报错

## 安全考虑

无新增安全风险。格式变更不影响文件读写权限、沙箱限制等安全机制。
