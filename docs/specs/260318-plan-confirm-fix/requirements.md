# 需求文档

## 简介

修复 pi-prototype 规划模式中 `confirm_plan` 的用户确认环节：当前实现依赖模型二次调用 `confirm_plan({ confirmed: true })`，但模型在用户确认后不调用该工具（被 system-reminder 误导），导致无法退出规划模式。需改为在工具内使用结构化 UI（`ctx.ui.select`）直接完成用户确认，不依赖模型行为。

## 需求

### 需求 1 - 删除 confirmed 参数，confirm_plan 改为无参数工具

**用户故事：** 作为智能体开发者，我想要 confirm_plan 只有一种调用方式（无参数），以便消除模型需要理解二次调用协议的认知负担。

#### 验收标准

1. `confirm_plan` 工具的参数 schema 不再包含 `confirmed` 字段
2. `confirm_plan` 的工具描述不再提及二次调用流程

### 需求 2 - confirm_plan 使用结构化 UI 完成用户确认

**用户故事：** 作为终端用户，我想要看到计划后通过键盘选择（而非手动输入序号）来确认或修改，以便操作直观且不会因模型误解而卡住。

#### 验收标准

1. 当模型调用 `confirm_plan()` 时，系统应先展示格式化的计划文本，然后使用 `ctx.ui.select` 向用户展示结构化选择：选项为"确认并进入执行阶段"和"输入修改意见"
2. 如果用户选择"确认"，系统应该自动切换到执行阶段（切换工具集、持久化状态），并向模型返回成功消息
3. 如果用户选择"输入修改意见"，系统应该使用 `ctx.ui.input` 获取用户的修改意见文本，然后向模型返回该文本，保持规划阶段
4. 如果 UI 不可用（`ctx.hasUI === false`，如 print 模式），应降级为返回计划文本由模型处理

### 需求 3 - 清理过时的状态守卫和 system-reminder

**用户故事：** 作为智能体开发者，我想要移除不再需要的 `planPreviewed` / `previewedThisTurn` 状态守卫和相关的 system-reminder 指引，以便代码简洁清晰。

#### 验收标准

1. 删除 `planPreviewed` 和 `previewedThisTurn` 状态变量及相关逻辑
2. `before_agent_start` 中规划阶段的 system-reminder 不再提及 `confirm_plan({ confirmed: true })`，改为简洁的规划阶段指引
