# 技术设计

## 架构概览

所有改动集中在 `pi-prototype/src/plan-mode.ts` 单文件内，无架构变更。通过扩展现有 `confirm_plan` 工具的参数和行为实现两步确认流程。

## 改动清单

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `pi-prototype/src/plan-mode.ts` | 修改 | 唯一改动文件 |

## 详细设计

### 1. confirm_plan 工具参数扩展

**当前**：`CONFIRM_PLAN_PARAMETERS = Type.Object({})`（无参数）

**改为**：添加可选布尔参数 `confirmed`

```typescript
const CONFIRM_PLAN_PARAMETERS = Type.Object({
  confirmed: Type.Optional(Type.Boolean({
    description: "用户是否已确认计划。首次调用不传，返回格式化计划；用户确认后传 true 切换执行。"
  }))
})
```

### 2. confirm_plan 执行逻辑

```mermaid
flowchart TD
    A[confirm_plan 被调用] --> B{plan.yaml 有效?}
    B -- 否 --> C[返回错误：请先 write_plan]
    B -- 是 --> D{params.confirmed?}
    D -- false/未传 --> E[设置 planPreviewed=true]
    E --> F[返回格式化计划可视化]
    D -- true --> G{planPreviewed?}
    G -- false --> H[返回错误：请先预览]
    G -- true --> I[切换到执行模式]
    I --> J[重置 planPreviewed=false]
```

三条路径：
1. **首次调用**（`confirmed` 未传或 `false`）：设置 `planPreviewed = true`，返回格式化计划
2. **确认调用**（`confirmed: true` 且 `planPreviewed` 为 true）：切换到 executing
3. **违规调用**（`confirmed: true` 但 `planPreviewed` 为 false）：拒绝，提示先预览

### 3. planPreviewed 守卫

新增闭包变量 `let planPreviewed = false`：
- `confirm_plan()` 首次调用时设为 `true`
- `write_plan()` 成功写入时重置为 `false`（计划变更后需重新预览）
- `confirm_plan({ confirmed: true })` 成功切换后重置为 `false`

### 4. formatPlanNumbered 可视化函数

递归渲染树状编号列表，包含 skill 名称：

```typescript
function formatPlanNumbered(steps: PlanStep[], prefix = "", depth = 0): string
```

输出格式：
```
1. 分析需求并搜索相关技能 [技能搜索]
   1.1 读取任务描述 [文件读取]
   1.2 搜索匹配的技能 [技能搜索]
2. 实现核心功能 [代码编写]
```

- 编号：`prefix + (index+1)`，子步骤追加 `.`（如 `1.1`、`1.1.1`）
- 缩进：`"   ".repeat(depth)`（3 空格 × 深度）
- 每行格式：`{indent}{number}. {title} [{skill}]`（顶层用 `. ` 分隔，子层用空格分隔）

### 5. 系统提示词更新

规划阶段 `before_agent_start` 注入的系统消息更新为：

```
你当前处于规划阶段。
只允许使用只读工具，以及 search_skills、get_skill_content。
先分析任务与技能，再使用 write_plan 工具写入计划。
规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。
调用 confirm_plan（不传参数）会展示格式化计划供用户审阅，等待用户确认后再调用 confirm_plan({ confirmed: true }) 切换到执行阶段。
如果用户要求修改，使用 write_plan 修改后重新调用 confirm_plan。
```

关键点：
- 明确大目标是 `confirm_plan` 退出规划模式
- 不强制时机，由 agent 自行判断
- 说明两步调用流程

### 6. 类型更新

```typescript
type ConfirmPlanInput = { confirmed?: boolean }
type ConfirmPlanDetails = {
  phase: PlanModePhase
  error?: string
  ready_steps?: string[]
  pending_confirmation?: boolean  // 新增：标记计划正在等待确认
}
```

## 测试策略

- TypeScript 编译通过
- Codex 硬审（逻辑错误、边界条件）
- 人工验证 formatPlanNumbered 输出格式

## 安全考虑

- `planPreviewed` 守卫防止 agent 绕过用户审阅直接切换执行模式
- 无外部 API 调用或用户输入处理的安全风险

## Codex 验证发现

| 问题 | 严重性 | 处理 |
|------|--------|------|
| `planPreviewed` 不跨 session 持久化 | 低 | 可接受：resume 后默认 false 是安全行为 |
| plan.yaml 外部修改后 planPreviewed 未失效 | 低 | 可接受：工具是唯一修改路径 |
| `pending_confirmation` 无消费方 | 低 | 信息性元数据，未来可扩展 |
| `formatPlanNumbered` 缺少 skill 名称 | 中 | 已修复：添加 `[skill]` 后缀 |
| 系统提示词缺少"最终目标"表述 | 中 | 已修复：更新 before_agent_start 消息 |
| `write_plan` resetStatus 内存/磁盘不一致 | 低 | 已有问题，不在本次 scope |
