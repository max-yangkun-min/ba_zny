# 技术设计

## 架构概览

本次修改仅涉及前端 `web/apps/web/src/components/task/` 下的两个组件（TaskPanel、TaskItem），不涉及后端、store 或 schema 变更。新增一个纯函数工具文件 `task-hierarchy.ts` 用于层级编号和分组计算。

## 修改文件清单

| 文件 | 修改内容 |
|------|----------|
| `task-hierarchy.ts`（新增） | 纯函数：层级编号计算、任务分组、DAG 防御 |
| `TaskPanel.tsx` | 重构为支持层级编号、自动折叠、进度条、折叠态信息展示 |
| `TaskItem.tsx` | 去掉 depth 缩进，增加层级编号显示，支持任务组折叠 |

## 详细设计

### 1. 层级编号计算

从 `depends_on` DAG 计算层级编号：

```
输入: tasks = [{id: "a", depends_on: []}, {id: "b", depends_on: ["a"]}, {id: "c", depends_on: ["a"]}, {id: "d", depends_on: []}]
输出: {"a": "1", "b": "1.1", "c": "1.2", "d": "2"}
```

算法：
1. 找出所有无依赖的任务作为根节点，按原始顺序编号 1, 2, 3...
2. 对于有依赖的任务，取 `depends_on[0]` 作为主父节点
3. 按主父节点分组，组内按原始顺序编号 .1, .2, .3...
4. 递归处理多级依赖（如 1.1.1）

**DAG 防御处理**（Codex 审查发现）：
- 自依赖（`depends_on` 包含自己的 id）：过滤掉自依赖项
- 缺失父节点（`depends_on` 引用不存在的任务 id）：忽略该依赖，若所有依赖都无效则视为根节点
- 环检测：编号计算时使用 visited set，检测到环时将该任务视为根节点
- 重复依赖：`depends_on` 去重后处理

抽取为纯函数 `computeHierarchy(tasks)` 放在 `task-hierarchy.ts`，返回 `{ numbering: Map<string, string>, groups: TaskGroup[] }`。

### 2. 任务组（TaskGroup）结构

```typescript
interface TaskGroup {
  root: Task           // 根任务（无依赖的任务）
  children: Task[]     // 依赖此根任务的所有后代任务（扁平化，按编号排序）
  number: string       // 根任务编号 "1", "2", ...
  groupStatus: "done" | "in_progress" | "pending" | "failed"
}
```

组状态判定（**含 failed 状态**，Codex 审查发现遗漏）：
- 任何一个任务（含根）状态为 `failed` → `"failed"`
- 任何一个任务状态为 `in_progress` → `"in_progress"`
- 所有任务均为 `done` 或 `skipped` → `"done"`
- 否则 → `"pending"`

### 3. 面板折叠态

`TaskPanel` 的 `collapsed` 初始值改为 `true`。

折叠态 UI：
```
[ListTodo] 任务 4/6  [========----]  ● 编写登录接口 → 编写注册接口  [ChevronDown]
```

- 进度条：用 Tailwind 实现简单 bar（背景 muted，填充 emerald）
- 进度统计：`doneCount` 仅统计 `done`（不含 `skipped`），与现有行为一致
- 当前任务：第一个 `in_progress` 状态任务的 goal
- **下一个任务**（Codex 审查修正）：当前任务之后第一个 `pending` 且**未被阻塞**（所有 `depends_on` 均已 done/skipped）的任务 goal
- 文字过长时 truncate

### 4. 任务组自动折叠/展开

展开态下，每个 TaskGroup 的展开状态由两层逻辑控制：

1. **自动行为**（默认）：
   - `groupStatus === "in_progress"` 或 `"failed"` → 展开
   - `groupStatus === "done"` 或 `"pending"` → 折叠

2. **手动覆盖**：用户点击根任务行可切换该组的展开/折叠
   - 存储在 `manualOverrides` state（`Record<string, boolean>`）
   - 当 `groupStatus` 发生变化时，清除该组的手动覆盖，恢复自动行为

**实现方式**（Codex 审查修正，避免 render-phase mutation）：
使用 `useEffect` 监听 tasks 变化，对比 prevGroupStatusRef 与当前 groupStatus，状态变化的组从 manualOverrides 中删除。这样避免在 render phase 做 mutation，兼容 React 19 StrictMode。

### 5. 展开态高度限制

展开态的任务列表容器添加 `max-h-48 overflow-y-auto`（192px）。

### 6. TaskItem 改造

- 移除 `depth` prop 和对应的 `marginLeft` 缩进
- 新增 `number` prop（如 "1.1"），在状态 badge 前显示
- 移除 `blockedBy` 和 `critical` 显示（简化 UI，聚焦编号和状态）
- 根任务行可点击折叠/展开子任务（显示折叠箭头）

## 测试策略

- `task-hierarchy.ts` 纯函数：单元测试覆盖正常 DAG、环、自依赖、缺失父节点、空任务列表等
- lint + typecheck 通过
- 手动验收：在 dev server 上验证折叠/展开交互、进度条显示

## Mermaid 组件结构

```mermaid
graph TD
    TP[TaskPanel] -->|collapsed=true| CollapsedBar[折叠态: 进度条+当前/下一任务]
    TP -->|collapsed=false| ExpandedList[展开态: 任务组列表 max-h-48]
    ExpandedList --> TG1[TaskGroup 1]
    ExpandedList --> TG2[TaskGroup 2]
    TG1 -->|groupStatus=done| FoldedRoot1[折叠: 只显示根任务 ✓]
    TG2 -->|groupStatus=in_progress| ExpandedGroup2[展开: 根任务 + 子任务列表]
    TG2 -->|groupStatus=failed| ExpandedGroup2
    ExpandedGroup2 --> TI1[TaskItem 2.1]
    ExpandedGroup2 --> TI2[TaskItem 2.2]
```
