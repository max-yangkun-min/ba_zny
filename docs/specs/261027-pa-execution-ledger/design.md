# 设计与实现边界

## 依据与基线

用户提供《Muse-任务与活动记录机制说明.md》，本期复刻可观察的执行账本行为，不宣称已经核对 Muse 源码。用户最终确认：额外模型调用只有根据用户输入生成标题；没有 display 和额外摘要。用户修改 Muse 的取消策略：新消息不自动取消已派出的 worker。

代码基线为 main f980c4cae。旧 PR #4007 已关闭，其实现和未提交修复留在原分支/暂存中，本分支从最新 main 开始，不沿用批次整理代码。

## 账本单位

活动是一次用户根要求的执行上下文，不等于 BA session。PA 的 main 会话持续存在；初次安排、worker 回执后的收尾可产生几段 BA execution，都在发送前绑定同一活动。每条物理 execution 只属于一个活动。

worker task UUID 是可追加的执行任务身份，每条不可变 command/BA execution 都有独立绑定（command ID 区分代次，无需重复维护 generation）。追加已完成任务归新要求的新活动，旧执行和旧活动不重新归类。模型只填写任务要求，不填写根活动或执行来源 ID。

## 数据

新增 activity_threads（活动、标题、来源、创建时间）、activity_runs（活动、command、conversation、task、prepared request ID、BA execution ID、正式结果及回执状态）、activity_steps（执行、toolCallId、description、状态、首次序号）和发布消息的来源绑定。按 owner 隔离；请求、执行、动作的自然 ID 去重。

每条 commands 在入队时带 activityId，prepareSend 后先持久化 requestId，再发送。运行时回传 requestId/executionId/toolCallId，早于 ACK 到来的工具调用也能按 immutable requestId 找到来源。不能从当前 main 或最新 task generation 猜测。

## BA/SDK 契约

当前 ProviderTool handler context 只有 sessionId/signal；需添加运行时提供的 executionId、requestId、toolCallId。值沿 runner 调用上下文、内部 plugin gateway、单次 MCP Meta、app-tools RPC 传递，不进入模型参数，不存入复用连接的静态身份。公开 Web 插件调用不能伪造运行时 Meta。

执行中顶部直接消费现有 SDK description；结束后 PA 读取持久化消息，每条新消息由 RunHandle 标记 input_run_id，按本轮精确 ID 提取 description 步骤与 run_end 的 output/structured_result。记录恢复采用同一持久源，不改历史/流式投影协议。SDK stop(executionId) 仅转发现有 chat_run_id 能力，默认 stop() 行为保持不变；PA 不用无目标 stop 取消新输入之前的 main。

## 生命周期

1. 接收用户消息，在同事务创建根活动和待发命令；重复 requestId 返回原结果。
2. 新要求取代当前 main 执行：按确切 run ID 发停止，确认原 main 终止后再开始新轮次。旧活动的 worker 保持运行，description/结果/已发布文件仍归旧活动。尚未启动的被取代主请求如实记为中断。
3. main 创建 worker 时，平台从工具上下文获得父执行，登记 activity/task generation，随后启动。创建不等待模型总结。
4. worker 结束，以其执行 ID/generation 留结果并生成带原 activityId 的内部回执。main 正忙时不投递该回执到当前执行；空闲后在原活动上下文处理。
5. main 对该活动已知的全部 worker 结果完成收尾、对应轮次正常结束且无剩余执行时，活动完成。收尾又被新发言打断时，保留待处理结果，不冒充完成；下次空闲继续处理原活动。
6. main 自己的工作被打断且无 worker/剩余回执时，活动记为已中断，不自动重做用户未要求恢复的操作。失败与等待用户按真实终止事件记录。

停止 ACK 只表示请求受理，不表示执行已经停止。新活动不能被旧 stop 误伤。已发布消息/邮件等不可逆副作用不回滚，取消后迟到的结果照原来源保存；停止旧 main 不关闭 worker 的工具来源。

## 文案与显示

用户输入后异步调用一次无业务工具的标题生成，输入只有该要求；可靠投递沿用原 requestId，标题过程不属于用户活动动作。定时等后台活动直接使用已有标题。正文使用对应 main 收尾 output、worker submit_result 与实际发布的消息/文件，不调用第二次模型整理。

后续修正（#4026）：标题回填按该命令的 delivery.executionId 读取持久化 run_end.structured_result，不依赖 SDK 内存 lastRun；后者在断线或重启后可能缺失，导致生成成功仍一直显示临时原文。结果尚未持久化则保持命令待收尾，失败则结束标题命令并保留临时标题，不阻塞主任务。不重新生成已结束标题命令，不回填旧活动。

顶部显示正在执行的 description。历史按日期展示活动，详情保留 main、各 worker 的任务及步骤、结果和文件。不同根活动可同时进行；main 在天气活动运行时，问卷/股价 worker 的结果只更新原活动。原活动可显示执行中/等待主助手收尾，不因天气结束而完成。

## 退出路径

删除 display coordinator、role、Skill、工具注册与唤醒。旧 work_activities/goal_events 数据保留只读，不回填新的活动归属；旧活动错误附件不自动修复。现有用户消息、文件、goal 管理、定时和 proactive 继续使用原执行能力，进入账本时显式登记来源。目标观察/行动新产品结构不在本期展开。

## 验证

必须验证：早于 ACK 的工具调用；用户 A 派两 worker 后转 B；worker 交错返回；收尾被 C 打断；同 task 追加新 generation 后旧结果迟到；stop 重试不停止新 run；普通聊天零动作；标题失败；问题回答专门恢复；定时/proactive 来源；断线/重启和跨用户访问。流式与历史动作、结果和文件归属一致。

本期涉及公共 SDK 和 Go/PA 接线；编译受影响 Go 交付目标，检查 SDK/Web/扩展类型与投影契约。若涉及 Python，检查同步 IO 与热路径耗时；不能只凭功能测试声称性能无回退。未取得真实模型或部署证据时明确列出，不部署、不自动合并。

## 当前实现限制与取舍

PA 主执行队列持久化的新用户命令也是取消意图，停止失败会重试，直到旧 run_end 可恢复才启动下一轮。未知/丢失回执先按同一 prepared 请求恢复，不能另造请求。

列表暂沿用产品现有最近 100 条上限；旧工作沿用只读入口，不做大规模历史迁移。活动详情按需加载结果、文件和步骤，快照不读取正文。目标产品保留管理、主动调研、直接观察和关联行动结果回流；仅移除 display 对普通工作的额外摘要/进展整理，历史记录不删除。

应用动作回执按 command ID 与模型提供的 requestId 共同去重：同一物理执行重试不重复发布，后续执行复用简单名称不会返回先前活动的任务或文件。邮件沿原独立邮件回执协议，不改变发送授权和服务商幂等键。

## 同步 main #4017

实现期间 main 合入目标观察/行动（370efb501），保留该产品能力。每条 worker 命令在入队时冻结 taskGeneration；行动回流使用该物理命令的 generation 与已发布消息/文件，不读取 task 最新代次或整段会话。追加只排队，不把仍在运行的旧代次伪装为停止。原生回答沿原 instruction 的代次恢复；未记录代次的历史命令不推断回填目标关联。
