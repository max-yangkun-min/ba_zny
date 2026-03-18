# 实施计划

- [x] 1. 重构 confirm_plan 工具参数和类型
  - 将 `CONFIRM_PLAN_PARAMETERS` 改为 `Type.Object({})`
  - 删除 `ConfirmPlanInput` 类型
  - 删除 `ConfirmPlanDetails` 中的 `pending_confirmation` 字段
  - 更新 `confirm_plan` 的描述文本，移除二次调用相关说明
  - _需求：需求 1_

- [x] 2. 重写 confirm_plan 的 execute 函数
  - 修改 execute 签名，声明第 3-5 个参数（signal, onUpdate, ctx）
  - 实现 ctx.hasUI 分支：sendMessage 展示计划 + ctx.ui.select 选择 + ctx.ui.input 修改意见
  - 实现 !ctx.hasUI 降级分支
  - 将 signal 传递给 select/input 调用
  - 确认后调用 updateUi(ctx)
  - _需求：需求 2_

- [x] 3. 清理过时的状态变量和逻辑
  - 删除 `planPreviewed` / `previewedThisTurn` 声明
  - 删除 `write_plan` 中 `planPreviewed = false` 的重置
  - 删除 `turn_end` 中 `previewedThisTurn = false`
  - _需求：需求 3_

- [x] 4. 更新 before_agent_start 的 system-reminder
  - 简化规划阶段提示词，移除 `confirm_plan({ confirmed: true })` 相关指引
  - _需求：需求 3_
