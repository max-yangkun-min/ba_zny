# R5 准备：日志订阅与 SDK 游标

Related to #3151；Related to #3161。本文件说明准备代码，不代表已切流或通过 box 验收。

## R5 准备阶段接入边界（S1 前）

本节记录准备版本边界，S1 实际切换与新增验收见文末。准备版本生产仍用 `SocketBridge.replay_and_subscribe`。`socketio_handlers.subscribe` 与
`subscribe_batch` 不导入新服务，也不创建 Redis 客户端、轮询任务或日志 reader。
Python SDK 保持 `after_sequence`。TS SDK 只在收到有效持久信封后发送
`after_log_seq`；旧 Python bridge 不发信封，因此现有订阅内容与投影行为不变。

## 数据与投递

- `RunnerLogReader.Read(ctx, after)` 是 Go server 内部适配器；调用方先完成会话权限校验。
  每份 reader 只绑定一个会话，并串行调用。复用 `ReadRootEntriesAfterAt`，读取完整行，
  用文件身份识别原子截断；无新增文件解析器，也不调用读时图片迁移。
- 完整投影与游标之前的基线投影都调用 REST 的
  `BuilderProjector.ProjectHistorySnapshot`，使用相同 Context 访问策略。
  只交付不同的 `turn:snapshot`，保留全部历史字段；子循环、提问、压缩等显示不重写一套规则。
  `EventsFromRecord` 负责任务、工作流与后台完成通知；`BusinessRunStatus` 负责根 run 生命周期，
  手动压缩不产生聊天开始/结束。
- 新的持久信封仍在 `turn:events` 内：
  `{type: "log:record", log_seq, payload: {events: [...], kind, epoch?}}`。
  一个日志记录只有一个信封，多个派生事件一起去重；无可见事件的记录也推进游标。
  `turn:snapshot` 的 payload 是 `{turn: REST投影}`。
  纯界面通知使用 `log:notification` 包住 EventsFromRecord 的原事件，更新任务/工作流/后台状态，
  不再次进入 turn 投影，也不把收尾注解当作新 run。后台状态转换在 SDK 两条通道共用。
- `LogSubscription` 先捕获 Redis Stream 的真实位置（空流为 `0-0`），再读日志，
  然后从该位置读取实时缓存；再次读日志覆盖两步之间的追加。实时持久记录只提示补读，
  不代替日志事实。每次 poll 都核对日志，所以缓存裁剪或发布失败不会留下持久缺口。
- Redis 断线返回 False，不在模块内启动重试任务。恢复时重新捕获位置，发送
  `{type: "log:retract", payload: {}}`，再从最后成功交付的持久游标补推；
  不要求浏览器断开，不要求 run 仍在运行。项目/Socket 投递错误向调用方传播，不推进游标。
- 临时多事件同样使用一条 `log:delta` 信封，携带 events 与 step/delta 序号，避免去重时只保留第一条。
- 临时增量仍按 `step_log_seq/delta_seq` 去重，不推进持久游标。模型重试的
  `llm_reset` 清除对应 step 的增量进度。完整步骤结束后，不再重播旧步骤的增量。
  当前只有根循环生成 `step_start/step_end` 和 token 增量，根步骤串行；并行子调用在
  父步骤内完成，循环起止使用 `loop_started/loop_ended`，不会各自关闭步骤。因此 Python 的
  `closed_before` 与 SDK 的结束清理使用根步骤水位。未来若接入子循环 token 流，必须
  同时重新审视步骤关闭身份，不能直接沿用该水位假设。

## SDK 与消费方

`AgentSession` 与 `SessionHub`（完整/状态、单条/批量订阅）复用 `LogCursor`。
`log:retract` 或新 truncate epoch 重置临时投影并调用现有历史重载；重载之前记录
live 边界，之后到达的实时内容由现有窗口合并保护。持久游标不会因 run_id 改变或撤回而重置。
重载同一时间只执行一次，只在成功替换后确认本次目标；结束时若期间收到了更新的请求，
无论本次成功、返回 false 或抛错，都立即处理最新目标。没有更新请求的失败等待下次投递，
不自动循环重试；身份切换销毁旧实例后不继续执行其待处理请求。

agent-react、内置 Web 和浏览器扩展复用这条链，不另加 UI 判断或 SDK 版本门槛。
旧 `sequence` 与 `stream_sequence` 不改名、不复用。

## S1 必须完成的接线

1. 权限校验之后，将 Go reader 的异步查询适配到 `read_log`；将 runner 临时事件映射到
   现有 wire event 的异步转换适配到 `project`。持久 events 已由 Go 转换，不在 Python 再投影。
2. 按 sid/session 管理显式订阅、取消与 Redis 恢复后的 poll；连接 emit 需要覆盖完整与状态模式。
   仅状态订阅可过滤显示 events，但仍发送每条持久信封，保证其游标连续。
3. 在一次原子切换中替换两处生产订阅入口。生产 Python 路径退出前不能启动这条链。
4. 在 box 补四种续传场景，以及 Redis/AOF、真实多 worker、Web/扩展的实时/历史逐字段对照。
   当前隔离测试不冒充这些实机证据。

## 验证

Go 回归比较补推的快照与 REST 同一 projector 输出，检查重试、旧记录序号、残缺尾行、
截断纪元、高水位和读取不改变文件。Python 隔离回归检查订阅边界、两个 run、Redis 恢复、
投递失败与旧步骤增量。SDK 回归检查完整/状态订阅游标、批量重连、撤回、纪元重载，
并运行既有聊天一致性夹具、Web/SDK/扩展类型检查。

不新增环境变量、后台扫描、版本协商、历史写入或跨版本额外保证。Go 有新记录时需要
生成当前和基线投影；无新增记录且没有投递重试时直接返回，不重复投影。真实长日志负载
仍在 B9/B13 验收中采样，不以单元测试代替性能证据。

## S1 接线后的增量与投递计时

- S1 将非 native 的单条/批量订阅接到上述 reader；native 仍保留原桥。Go LLM 的 thinking、正文、工具创建与参数碎片共用 step/delta 游标；错误只返回最后一次尝试的部分输出，不执行未完成工具。`_blocks` 保留可见顺序，模型请求起点、总时长、首 token 和解码时长与最终历史一同持久化；内部重试的等待仍计入逻辑请求与首 token 时长，只重置解码区间。`stream_presentation.json` 由真实 Go REST/R5 投影校验，SDK 用同一份真实 wire 和快照验证增量 → 持久结果 → chat:end 不覆盖、不新增同 ID turn。
- qwen3.5 名称子串仍启用既有模型专用 XML tool-call 修复，其他模型不启用；原生 tool_calls 优先。仅完成响应转换完整 function/parameter，content 中保留工具两侧正文顺序，reasoning 来源保持既有回放语义。不引入通用 patch 注册框架。
- `first_token_delivery_ms` 与 provider `first_token_ms` 是不同指标。R5 使用首个可见增量的真实 `ProducedAt` UTC 到 owner Socket ACK 的区间；这是跨进程墙钟指标，依赖时钟同步，不声称与旧单进程 monotonic 计时精确等价。缺时间、无 ACK、负区间、断线或撤销 owner 权限不造值；viewer 不注册计时 callback。一次重试 reset 会废弃旧候选，持久快照的真实 started_at + first_token_ms 再核验来源，覆盖日志先补到、Redis reset 后到的顺序。
- owner ACK 不阻塞订阅或聊天；只在对应 assistant 已持久后，经现有 R2 `history/write` 提交 `turn_timing` 注解，使用稳定 `turn_timing:<turn_id>` command_id。多 owner/worker 竞争由 R2 保留第一个接受的命令，不以晚到回执覆写；新 turn 的回执不能写到旧/其他 turn。客户端继续复用原 Socket ACK，无新增 SDK/API 版本协议。
- 计时只有 first-delta/reset 解析时间、ACK 一次复验权限；空闲 poll 不新增查询。每 Socket 最多一个未回执计时 callback，最多缓存 512 个 turn 候选、128 个有 5 秒上限的异步计时任务；资源不足时放弃可选指标，关闭/断线清理观察与任务，不 StopRun。规范历史注解由唯一 Go writer 完成，失败不影响聊天；同步时钟和真实多机网络性能仍须在部署验收中检查。
- 普通 Write/Edit/Bash 的文件变化从已持久 tool message 的 `_workspace_changed`/`_changed_paths` 派生 `workspace:changed`，在含工具结果的 snapshot 后通知文件树。此消息不携带 CD 的 `workspace_change`，不改变 cwd。
- Provider 的 429/5xx、连接/读取失败、idle 与真实断流统一在 Go Client 的单层预算内处理：初次请求加最多 3 次重试，退避 1/2/4 秒。认证、余额/配额耗尽、模型不存在、400/Context 超限、TLS 校验失败和调用方取消不重试。正常 EOF 前有 `finish_reason` 或已有 `[DONE]` 都算明确完成；两者均缺才是断流。退避可取消，只有实际开始下一次请求前才发既有 Reset；退避中取消保留当前 partial，重试后仅保留最后尝试的内容、工具与计时，不重放上一轮已执行工具。真实 HTTP 与根/子循环回归覆盖混合错误共用次数、终止形式、取消及历史收敛。
