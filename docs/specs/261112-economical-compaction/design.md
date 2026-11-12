# 会话整理偏好由 runner 执行

Related to #4472、#4132。

PA 过去用 SDK、账本和定时检查推测空闲，再查询用量和调用手动整理。该判断不能代表 Go owner、原生提问和持久输入队列的实际状态。本变更让产品只保存 `default` / `economical` 意图；main 声明 economical，worker 和独立助手保持 default。旧 PA 主会话沿既有配置版本同步补齐，不增加迁移后台任务。

配置更新已经由 Go `history/configuration` 持有历史 writer，Python 只提交配置资源。复用该入口，在配置提交后用同一 owner 边界检查队列和原生等待，提交一次既有维护执行。配置版本生成确定维护身份，重试不换身份。真实数值与触发策略留在 runner；执行中 default/auto 的预算不因产品偏好变化。

## 消费与空闲边界

触达 I1/I2/I4/I5：整理期间输入进入 BA 原队列，按原请求与执行身份消费；整理不更改业务执行结果；实时、历史与恢复必须认识同一整理。I3 通过现有工具路由和 PA 持久发布验收，不新增工具或发布机制。内置 Web、PA、扩展及嵌入宿主均消费共享 SDK。

统一发送的当前 leader 会保留 claimed，直至 dispatcher 验证实际消费后结算。空闲检查不能把所有 claimed 都当忙碌，也不能按 run_start 把它们一概排除。只有 root user 消息的 client_request_id、input_run_id 与该请求和执行完全匹配时，才可排除该 leader。未消费的 pending、其他 claimed、尚未结算的 delivering 都阻止新整理。原生提问等待不算空闲。

## C4 的实际缺口与选择

受控摘要停在真实 runner 内时，一次运行观察到维护 run_start 已持久、SQL 输入已 consumed，但 SDK activeCompaction 消失。压缩开始目前只是临时事件；后续 history 替换只能看到没有压缩开始事实的页面。因此“历史缺席”不能区分真实仍在摘要与旧临时残留。

PR #4476 的当前 P1 review（4548996829）指出同一边界，不能通过直接保留所有 streaming 或直接清除 replay start 解决。它的 pending 对账也依赖具体维护身份，不能替后端构造尚不存在的进行事实。

另一个恢复边界是：finishAndCompact 先写业务 run_end，再生成摘要；此时没有 unfinished business 可以恢复。已有维护执行同样在 StartClaim 入场就 ACK，DetectOrphans 又只查询业务 running，不能把“写了 maintenance run_start”误称为已验证重启恢复。

评估过两种收口：

- 标准持久压缩开始事实与原终态共用一个压缩 ID，由 Go/SDK 共同投影；无消息、分支、Context 预算重写含义。失败和中断亦必须持久，恢复沿 owner 失联处理。代价是每次实际摘要多一次追加，并需明确维护与业务结束后 auto 的清算入口；不新增独立轮询或状态库。
- 所有新的经济空闲整理使用既有维护执行，以 durable run_start/run_end 推导进行/中断，并将此类 claim 的 ACK 延至 Close，复用既有 ClaimStale。代价是执行结束后的低用量预检、摘要身份映射以及共享维护投影需一起收敛；不能每条输入无条件增加一次准备与空维护执行。default 的既有执行中/收尾策略保持独立。

最终选择第二种。经济整理在执行结束后仅做共享预算预检；确实超限且真实队列允许才生成维护请求，释放原 writer 后提交，既有 admission 序号在维护入场重核，避免快 runner 与刚提交配置/结束执行的 writer 争锁。

维护请求的经济标记随现有 run_start/run_end 保存，Go 与 SDK 把这两个事实投影为同 runID 的整理开始和兜底终态。具体摘要/失败记录优先，兜底不会覆盖摘要；相同 ID 只保留一项投影。没有新增开始 kind、状态表、轮询或第二套压缩状态机。

此类请求跳过入场 ACK；Close 必须从持有的 journal 确认本 run_end 已写后才 ACK。未终态 Close 仍保留 PEL。SIGKILL 后等真实 runner registry 到期，再由已有 ClaimStale/XCLAIM 和 StartClaim(reclaimed) 写中断终态，不自动重跑摘要。正常摘要错误/取消沿既有 failed/interrupted 结果，下一输入继续。

`default` 既有执行中与收尾 auto 行为保持；本次不把业务 run_end 后的旧 auto 改为可续跑摘要，也不复制 #4476 的尚未终审对账策略。现有 #4321 的一般性旧临时状态问题不在本 PR 中声明关闭。上述边界均不依赖 PA activity 状态或 Python 决定时机。最终运行证据记在 PR；当前 C4 回归仍在补验。

配置路径与执行结束路径的成本不同：配置更新按版本提交一次维护，尚不预读完整运行预算；低用量可能留下 completed/compaction_skipped 的维护终态，但不请求摘要模型。“低用量不建维护”只适用于 finish 的 NeedsIdle 预检，不适用于配置更新。已有配置版本同步复用此行为，不新增周期检查。

## 持久维护事实的订阅边界

持久维护属于当前选中分支，full/status 的初次回放、增量和重新订阅均复用 AnswerBranchEntries 选择；idless 控制用 log_seq 对齐，不能按空 entry ID 或仅按 run_id 猜可见性。未选中的控制只推进游标，不产生生命周期。仅有经济控制的新批次才构造去掉 run_spec/recovery_request 的分支视图，避免状态订阅再次解码冻结提示词。

status source 保留标准 compaction 生命周期；SDK 与完整快照一样将本地生成的 compaction turn 登记到 turnsById。这样没有快照的状态订阅也能从同一 start 接受持久 terminal，终态后的晚到 start 不会复活整理。
