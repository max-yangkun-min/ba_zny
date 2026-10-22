# PA 子任务显式提交结果（#3889）

## 决策

基线：`1f07be12e`。原问题由 PA 将聊天消息窗口当作执行完成依据引起。
本次按用户确认的方向替代 issue 最初的历史分页建议：worker 禁止直接提问和派生智能体，
复用 BA headless / `submit_result`。缺少信息时提交阻碍，由 main 决定如何澄清。

BA 拥有执行状态与提交结果；PA 拥有任务状态、业务结果回执及 generation 去重。
`completed` 表示 BA 执行结束，成功交付还要求 BA 提供有效的提交结果。
普通 assistant 回复与发布用户消息均不能代替提交。

## 接线与边界

- SDK `PreparedSendOptions.headless` 原样进入可靠队列；Go 校验和 Python 准备输入共享该字段。
  不改投递幂等、运行中 steer、持久化请求或现有 stop 契约。
- SDK `SessionState.lastRun` 保留 BA `chat:end` 的 run ID、状态和原始结果。
  实时通知与持久化日志补发共用记录逻辑；结果不依赖当前聊天窗口。
  收到日志撤回或 epoch 变化时清除旧结果，随后由 BA 执行记录恢复。
- 投递查询的 execution ID 对初始执行使用 execution_id，对 steer 使用 target_run_id。
  这是已有执行归属的公开表达，不创建新的执行状态机或数据库字段。
- PA 仅在无待发送指令、无待执行队列、非 streaming 时查询本轮投递回执。
  回执必须已消费且与 lastRun 对应，避免续派误用上一轮 completed。
  查询期间发生追加、停止或重置时不提交过期结果。
- 正常观察通过现有 wake/process 调度，重启也走 process，busy 保证同会话串行。
  成功、失败与中断结果按现有事务写任务及一次 main result command，再唤醒 main。
- BA 没有返回有效提交结果时不能标成功；失败原因包含在 main 回执中。

公开 SDK 仅新增可选发送参数与执行结果快照，不新增版本校验。内置 Web、扩展、
嵌入式 SDK 沿用同一 AgentSession；它们不启用 headless，不改变聊天展示和发送方式。
Python 只新增参数透传与既有回执字段选择，不新增同步 IO、计算或串行等待。

## 非目标与旧会话

不改 CRM、部署、数据库结构或网络，不追加真实验收会话的消息，不重新执行任务。
不通过加载历史或最后一条 assistant 内容兼容旧的非 headless 结果。
旧执行没有 submit_result 时不能凭 completed 冒充成功；不改写其历史或伪造提交。

## 验证要求

- 窗口没有指令时仍消费 BA 提交结果，生成当前轮回执并唤醒 main。
- SDK 从 live 与重连日志补发恢复相同结果，不扩大消息窗口。
- 续派未执行、pending/uncertain 指令、队列未消费、streaming、停止及异步查询后的追加均不误收尾。
- 重复对账、重建 Engine 后对账不重复回执；失败/未提交交给 main。
- 执行针对性 Go、SDK、PA 回归及类型检查，验收结果在 PR 记录。
  未经真实 BA 恢复链验收时明确注明；真实 CRM 会话保持原样。
