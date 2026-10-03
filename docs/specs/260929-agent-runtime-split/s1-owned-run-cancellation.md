# S1 非交互运行取消与收尾所有权

对应 PR #3229 review discussion4163742116。基线为 9000cf3fd4633aca6d38d1302dfd77f4d66e3502。

## 问题与不变量

原路径在 Python 观察者取消后只投递 StopRun，随后调用方就把业务记录与 waiter 结算；运营分析还立即删除临时容器和文件。Go 独立运行尚未写入 run_end 时，业务记录已经声称停止，启动恢复又跳过 settled waiter。真实 SQLite + SchedulerService.shutdown 回归确认了这个顺序；不把测试 provider 当成真实 Docker 终止证明。

**可能已经投递的非交互运行，只能在观察到同一 session_id/run_id 的持久 run_end 或 run_rejected 后结算业务、释放临时资源。请求的等待可以有界结束，但持久责任不能随请求取消消失。** 明确未投递是唯一无需终态记录的例外。

## 一个所有权边界

- `settle_owned_run(..., after_settle=...)` 在首次 await 前登记按 ticket 去重的本进程收尾任务，任务统一拥有日志观察、SQL 结算和结算后清理。
- 调用方最多等待 5 秒；返回 False 表示仍待处理或已由其他 owner 结算，不能据此清理。原取消、超时继续传播，运营分析已校验的结果与业务结果被闭包冻结，晚到终态不改变原决定。
- 使用现有 waiter 表与 SQL CAS。正常 owner 仅能结算 waiting。业务更新与 waiter=settled 在同一事务提交；只有胜者执行 after_settle。清理失败只重试清理，不重放入库或业务事件。
- 日志读取、数据库、清理中的同步 IO 均离开 event loop。不持有数据库事务等待 Redis、runner 终态或异步清理。
- StopRun 投递有独立 5 秒期限。失败保留错误并重试；一个请求被接受后不反复堆积相同 stop。StopRun 的成功回执从不作为停止证明。

## 投递是否确定

先准备不可变请求，再登记 waiter，再尝试 Redis 投递。登记线程取消安全，未结束前不能释放调用方。

明确队列拒绝、刚登记后尚未开始投递的取消，通过本进程未投递证据复用同一 SQL CAS。证据只能由本次真正新建的 waiter 得到；同 ticket 的旧投递可能成功，新重试被拒绝不能推翻旧投递。开始 Redis eval 即清除未投递证据；eval 取消、断线或 ACK 丢失均视为不确定。

Go answer 端点只准备回答历史；run_id 的形式不能区分交互与非交互所有权，普通 Socket.IO 和浏览器扩展也会指定 run_id。Python 在准备请求中传 `resume_on_restart = (owner is None)`，Go 与回答一起原子持久化该可选布尔值。只有显式 true 的回答可以按原 run_id 自动恢复；false、null 或格式错误都不恢复。旧记录缺少字段时保留确定性 answerRunID 的既有规则，不猜测旧自定义 ID 的所有权。

重复准备只返回原回答的 run_id、branch_tip、admission_log_seq，不追加回答、不改变首次持久化的恢复分类。恢复投递沿用该回答的 entry ID 与 log sequence 作为现有 BranchTip/ExpectedAdmissionLogSeq；其他历史、回答或新运行抢先时由原 admission 检查拒绝，既有 detached annotations 和无边界事件不新增限制。非交互回答始终沿用准备、登记 waiter、投递的边界，崩溃或取消后不会被通用回答恢复自动启动；没有新增 SQL 状态或恢复框架。

## 重启与关闭

- 启动恢复保留现有 waiting→interrupted 标记作为旧 owner 的成功结算栅栏，但不提前改业务终态。登记恢复任务后继续启动和 activate，不等待尚不能运行的 Go 服务。
- 恢复任务观察到终态后才用 interrupted→settled CAS 写入业务中断。停机期间成功完成也不恢复成功；这是既有非交互业务语义。
- 每个 worker 管理自己登记的收尾任务，只有全局启动扫描归 daemon worker。
- 关闭先停止业务生产者，取消并等待原 owner 转交收尾；维护服务、HTTP client 和 Redis 在有限收尾期间保持可用。收尾 join 到期后停止观察，未结算标记留给下次恢复，再关闭维护与传输。
- 新增的终态等待和 StopRun 投递有界；不把既有取消安全 SQL、Docker 或文件系统操作的完成时间宣称为整个服务的硬停机上限。

## 入口与旁路

定时任务、看板任务、headless Socket.IO 和运营分析使用同一收尾入口。ForkResume 的取消处理覆盖 submit、observe_start、observe_end 全范围。看板显式停止保持 STOPPING 到真实终态；已有 interrupted/settled marker 不能通过临时新 ticket 绕开。

定时任务启动批量中断、运营 scheduler 释放租约、owner 恢复、过期租约接管均排除 waiter-backed 记录。运营分析在尚无停止证明时保留独占租约，过期 heartbeat 取消原任务；不能启动新的分析来掩盖旧运行仍可能执行。

## 资源清理与崩溃窗口

运营分析的在线与启动清理共用已有 Go history writer 保护的删除回调。回调重新校验临时会话、工作区和 provider 身份，确认容器删除后先删输出，最后才删会话元数据。Docker 普通 stop 的 best-effort 失败不能当成清理成功；容器或文件删除失败保留元数据供重试。已 settled 的标记可能代表明确未投递，不要求虚构不存在的终态记录。

SQL 与外部资源不能跨崩溃恰好一次提交。进程内由 CAS 胜者保留清理责任；重启用现有会话或当前看板 generation 元数据找回遗留清理，并在现有 history guard 内重新核对，按幂等方式执行，不重复通知来源会话，也不能停止后继 run。

## 明确不做

没有新表、持久状态值、通用持久清理框架、Go consumer 业务结算或新的取消协议。没有改 Windows、用户电脑或部署环境。

如果 StartRun 是否到达始终未知，且该 ticket 从未出现持久终态，waiter 与资源会保持未解决，关闭不因此永久等待。当前 Go idle drain 不会为这种 StopRun 生成拒绝凭据；本次不伪造 run_end，也不顺带引入新的 admission tombstone。日志明确报告投递/观察失败，后续需要人工调查或独立设计权威的未开始取消回执。

## 验证要求

真实 SQLite owner + JSONL 栅栏覆盖：取消/重复取消、错误 run_id/半行、StopRun 失败、明确拒绝与不确定 ACK、同 ticket 重试、grace 到期与晚到终态、单 SQL 结算与清理重试、有限关闭与重启栅栏、运营超时已提交结果、租约旁路、看板 STOPPING 与容器删除拒绝、结算后崩溃的幂等清理。PostgreSQL 复用既有隔离 fixture；未配置服务时明确报告跳过。测试 provider、真实 Python/SQLite 与实际 Docker/部署验收分别报告。
