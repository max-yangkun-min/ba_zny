# PA 可靠消息的 steer 投递

关联 #3849；基线 eec80d5a6。替代将 PA 的可靠输入一律作为下一轮输入的行为。PA 消息在运行中应引导当前执行，空闲时启动运行。

## 所有权与时序

SDK PreparedSendOptions 增加 queueWhenRunning；PA 显式设为 false，其他可靠发送保留原默认排队。发送意图随原 request ID、正文和资料一起持久化，重试不得改写请求。BA queueDispatcher 对运行中 pending 且声明 steer 的输入调用既有 deliver，使用同一 item ID 写 AppendInput；通知丢失或服务重启可通过扫描恢复。没有当前运行时仍走既有 Claim/启动路径。自动投递遵守队列暂停，显式“立即发送”仍可补充；PA 新的用户指令沿既有 resumeQueue 恢复暂停队列，内部回执不自行恢复。数据库队列承担可靠投递，不代表用户消息的产品语义是排队。

不可修改正文/参数与能否补充当前运行是两件事：已保存输入允许立即发送。deliver 与重试 publish 共用命令构造，保留 client_request_id 和 context_attachments。渠道 Context 仍需要独立输入，不改变其约定。

runner 在配对边界消费输入，先把附加资料变成标准 Context atoms 并交给 ContextProjector，再记录 steer 用户消息；所有记录由当前 owner 顺序写入。返回的 Context 与用户消息均进入模型，用户消息保留资料元数据，供流式与历史一致投影。更新当前运行的资料 atoms，恢复时从同一 run 已持久化的 steer 恢复资料，保证压缩后不会回退到运行初始资料。

## 范围与验证

不修改数据库 schema、部署或版本，不重发 preview 现存业务消息，不改变普通聊天的显式排队或渠道 Context 语义，也不重写 #3677 的生成抢占和工具让路。

回归覆盖：PA 发出 steer 意图；SDK 持久化与 ACK 重试；运行中自动 deliver、空闲启动、扫描恢复；已保存输入手动 deliver；附加资料进入标准 Context，重复命令去重，压缩/恢复保持最新资料。使用离线受控 runner 验证，不声称已部署 preview。
