# 需求文档

## 简介

在执行模式下，系统在工具执行完成后自动调用 LLM 判断 Plan 中各 step 的完成状态，并实时更新前端 PlanVisualization 组件，让用户随时掌握当前 plan 的执行进度。

## 需求

### 需求 1 - Plan 状态模型

**用户故事：** 作为用户，我想要看到 plan 中每个 step 的执行状态（待执行/进行中/已完成/失败），以便了解当前进度。

#### 验收标准

1. 系统应该为每个 PlanNode 维护 status 字段，取值为 `pending`、`running`、`done`、`failed` 之一
2. 当进入执行模式时，所有 step 的初始状态应该为 `pending`
3. Plan 状态应该直接持久化到 PLAN.yaml 文件中（为每个 step 添加 `status` 字段），PLAN.yaml 作为 plan 状态的单一数据源

### 需求 2 - Plan 状态更新触发机制

**用户故事：** 作为用户，我希望系统在关键工具执行节点自动更新 plan 状态，无需手动干预。

#### 验收标准

1. 当 `RunSkillTool`、`Agent`、`Write` 工具执行完成后，系统应该每次都触发一次 plan 状态更新
2. 当其它工具执行完成后，系统应该每累计 3 次触发一次 plan 状态更新（维护计数器，到 3 时触发并重置）
3. 当对话结束或智能体退出运行时，系统应该触发一次最终的 plan 状态更新
4. Plan 状态更新应该通过 PostToolUse hook 机制触发
5. 仅在执行模式（executing mode）下且存在有效 plan 时才触发

### 需求 3 - LLM 驱动的状态判断

**用户故事：** 作为用户，我希望状态判断是智能的，而非简单的规则匹配，能准确反映 step 的实际完成情况。

#### 验收标准

1. 系统应该将当前 plan 树结构 + 最新工具执行结果发送给 LLM，由 LLM 判断各 step 的状态变化
2. LLM 应该输出结构化 JSON，包含每个发生状态变化的 step 的 id 和新 status
3. 系统应该支持通过新增环境变量 `FAST_MODEL`（或类似命名）配置用于状态更新的模型
4. 如果未配置 fast model 环境变量，应该 fallback 到主模型
5. LLM 调用应该是轻量级的：只传递 plan 树和最近的工具结果，不传递完整对话历史

### 需求 4 - 前端实时可视化

**用户故事：** 作为用户，我希望在现有的 PlanVisualization 组件中直观看到每个 step 的执行状态变化。

#### 验收标准

1. PlanVisualization 中的每个 PlanNode 应该根据 status 展示不同的视觉状态（颜色/图标）
2. 当后端推送 plan 状态更新事件时，前端应该实时更新对应节点的视觉状态
3. 刷新页面后，通过 REST 历史加载恢复 plan 状态，展示与流式推送一致的结果（流式/历史一致性）
4. 状态变化应该有平滑的过渡动画

### 需求 5 - 事件与持久化

**用户故事：** 作为系统，我需要通过事件系统将 plan 状态更新从后端传递到前端，并通过 PLAN.yaml 支持历史恢复。

#### 验收标准

1. 系统应该新增 `plan:status:update` 事件类型，payload 包含各 step 的状态映射
2. 该事件应该通过 SocketBridge 实时推送到前端
3. Plan 状态应该直接回写到 PLAN.yaml（为每个 step 添加 `status` 字段），PLAN.yaml 是持久化的单一数据源
4. 刷新页面后，前端通过读取 PLAN.yaml 恢复 plan 状态（与流式推送结果一致）
