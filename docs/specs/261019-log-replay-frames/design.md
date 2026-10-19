# 长会话订阅重放按游标增量、按消息大小切分

PA 主会话运行 740 轮后，每次打开页面都会重连一次：服务端订阅重放把整段历史的 `turn:snapshot` 收进同一条 `log:record`，再作为单条 `turn:events` WebSocket 帧发送（实测 5.5 MB）。公网入口以 1009（Message Too Big）关闭整条物理连接，客户端带着 `after_log_seq` 重连，但 `catchup` 又强制从 0 重放，于是永久循环。worker 会话与普通对话历史短，落在入口上限以下，不受影响。

设计分三层，彼此独立，缺一层都会留下同类问题：

1. **投影分布**：`RunnerLogReader.ReadCached` 不再把本次重放的所有 snapshot 提升到 `pending[0]`。首次投影（整段历史在一个批次里）把每个 turn 的 snapshot 挂到创建该 turn 的记录，使重放体积分散、单条记录不随会话总长度增长；实时批次则把本批 `Changed()` 的结果挂到批次最后一条记录，因为同一批里可能既有 assistant 记录、又有修改它的 tool result，按 `turn_id` 挂会落到游标之前。新 reader 带游标恢复时，用 REST 基线 diff 找出游标之后实际变化的 turn；若其 snapshot 所在记录已被游标跳过（上面的 tool result 场景），把它补挂到第一条待发记录，保证客户端不会越过更新。
2. **按游标恢复**：`runnerstream.catchup` 始终从 `sub.cursor` 读取，删除 `rebuild` 强制 `after=0` 的分支。新订阅对象天然带客户端的 `after_log_seq`；首次订阅的 `after=0` 仍拿到完整基线，`ReadCached` 原有的 `initial && after > 0` 基线 diff 因此重新生效，只交付与游标前基线不同的 snapshot。重连时用 `Source.Closed()`（最新 step_end/run_end/truncate 边界）初始化 `sub.closed`，跳过已经落盘的临时 delta。
3. **传输上限**：`socketiogateway.sendRunner` 在事件边界把 `events` 切成不超过 512 KiB 的多帧 `turn:events`，覆盖 live、catchup 以及 sender 合并后的批次。客户端本来就按顺序消费多条 `turn:events`，单条 `log:record` 不能拆分（会破坏 `LogCursor` 的 `log_seq` 语义），因此单个超限事件仍单独成帧，作为残余风险保留。

订阅者 8 MB 预算是面向实时流的背压，不计入首次重放字节，否则一条大重放在发送完成前就会把订阅踢掉；实时事件仍按原预算控制。sender 只对非重放批次回传 consumed，保证记账平衡。

验收：740 轮会话的首次订阅与带游标重连，`turn:events` 单帧均小于 512 KiB；带游标重连不再重复游标之前的记录；完整基线仍包含全部 turn snapshot，流式投影与 REST 历史一致；普通会话行为不变。

不做什么：不调整入口/代理的消息大小上限；不新增协议字段或版本协商；不重做重连状态机；不改历史文件格式。若部署仍经过 Python bridge，其 `_raw_event_frames()` 的单事件切分是独立问题，不在本次范围。
