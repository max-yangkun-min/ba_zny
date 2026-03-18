# 实施计划

- [x] 1. 扩展 confirm_plan 工具参数和类型
  - 添加 `ConfirmPlanInput` 类型（`confirmed?: boolean`）
  - 扩展 `ConfirmPlanDetails` 添加 `pending_confirmation` 字段
  - 修改 `CONFIRM_PLAN_PARAMETERS` 添加 confirmed 可选参数
  - _需求：需求 1_

- [x] 2. 实现 confirm_plan 两步确认逻辑
  - 添加 `planPreviewed` 闭包变量
  - 首次调用（confirmed 未传）：设置 planPreviewed=true，返回格式化计划
  - 确认调用（confirmed: true 且 planPreviewed）：切换到执行模式
  - 违规调用（confirmed: true 但 !planPreviewed）：返回错误提示
  - 更新 tool description 说明两步流程
  - _需求：需求 1_

- [x] 3. write_plan 重置 planPreviewed
  - 在 write_plan 成功写入后设置 planPreviewed = false
  - _需求：需求 1_

- [x] 4. 实现 formatPlanNumbered 可视化函数
  - 递归渲染编号层级列表（1. / 1.1 / 1.1.1）
  - 包含 skill 名称（`[skill]` 后缀）
  - 缩进体现父子层级
  - _需求：需求 2_

- [x] 5. 更新规划阶段系统提示词
  - 在 before_agent_start planning 消息中加入"最终目标"表述
  - 说明两步调用流程
  - 不强制调用时机
  - _需求：需求 3_

- [x] 6. 构建验证
  - pnpm build 通过
  - _需求：全部_
