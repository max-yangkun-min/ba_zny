# PA 可靠输入投递（#3514）

承接 2026-10-12 handoff。SDK 为一次普通文本输入生成 UUID，PA 将准备请求保存到 command.payload 后发送。发送、回执丢失、重启均复用同一请求，正文不再包含 delivery 标记。

## 接收与查询

可靠发送走现有 chat:append 队列（空闲即调度、运行中等待、暂停保留），而非缺乏持久化接收契约的普通 chat:send。后者及所有内置 Web/扩展/嵌入 UI 的行为不变。

prepared_chat_requests 保存不可变原始正文和 mode/model/thinking/reasoning 参数，与 queued_chat_messages 在同一数据库事务提交。复用会话数据库锁和 (session_id, client_request_id) 唯一约束；同 ID 不同内容/参数拒绝，同 ID 相同请求返回既有接受结果。队列状态和 execution_id 来自既有领取/消费记录，不新增运行状态机。记录保留至删除会话，不承诺删除后去重。

扩展侧栏的回执查询与 queue:list 一样沿 SDK 连接直达后端，不经过修改操作的浏览器控制桥。SDK prepareSend 不发网络，sendPrepared 返回 accepted/rejected/unknown，getDelivery 返回 accepted/not_found/unknown。查询事件 chat:queue:request 复用 Go gateway 的队列 owner 路由与 Python owner/license 鉴权。写入和查询在 Python 线程执行：队列领域仍由 Python 持有，复用比在 Go 重新实现事务更可靠；Go runner 的持久消费路径不变。

队列将手动压缩也视为忙碌，压缩结束前不领取可靠输入。每次领取恢复原始发送参数；当前正文沿用队列内容。可靠请求不可编辑及立即补充，避免恢复或重试改变参数；允许取消、重排、暂停和继续。执行请求不覆盖 session/client ID，不携带 arbitrary dict。

可靠发送仅支持普通文本及模式/模型/思考设置。不支持 AskUser 作答、whatif、replay 或多模态；调用这些能力仍用原 send，不默默降级。daemon 的可靠执行边界不在本期兼容范围。

## PA 与投影

每个 command 统一使用 SDK 可靠投递；附件上传、引用、任务回执组装完后生成 PreparedSend，将整个 JSON 保存后再联网。请求结果未知按原 ID 重试，不重组内容。任务完成通过历史/流式 ChatMessage.client_request_id 定位本轮输入，再沿用既有完成检查。

用户随后明确 PA 尚未上线，不需要向前兼容。删除旧 marker 发送与 uncertain 核对、deliveryVersion 分流；所有请求持久化 PreparedSend 后联网，任务完成只通过 client_request_id 关联本轮输入。

不移除工作空间/附件/引用正文：本期仅退出投递标记，Context 注入需另行设计。

## 验收

- 原始参数与队列项同事务；同 ID 重试唯一，冲突拒绝。
- ack 丢失、客户端重启恢复同一请求，服务重启复用现有队列恢复。
- 权限由当前 session owner 决定，查询不按客户端声明 owner。
- 排队调度保留 mode/model/thinking 参数；消费记录关联 execution_id。
- SDK 历史/流式同一请求关联；PA 前一轮终态不提前完成新指令。
- 所有 command 无 marker；未确认请求复用持久化的 SDK 请求。

真实预览 BA 尚不支持新事件，代码测试不能冒充预览升级验收。本期不自动发布/部署 BA 或迁移预览用户数据。

## 本地验证记录

- 队列领域与 Socket handler 相关回归 43 项通过；完整 Socket handler 70 项通过。并发 8 次相同 ID 只形成一个队列项，参数冲突拒绝；查询拒绝 viewer。线程事件将 DB 操作阻塞时，无关协程仍可调度，证明新写入不阻塞 event loop。
- SDK 全量 646 项通过、2 项既有跳过；PreparedSend 回执丢失后保留相同 payload/ID，历史与流式 ChatMessage 关联相同请求。
- PA 27 项通过；发送方法调用前数据库已有完整请求，重建 Engine 后只准备一次并复用同一请求；worker 追加等待正确轮次。
- SDK/PA 类型检查、生产构建、公开 API 报告、Go gateway 测试、Python Ruff、test duration/shard 校验通过。
- 无真实 PostgreSQL 并发或升级后预览沙盒验收；既有 PostgreSQL 会话事务锁与唯一约束复用，不能把 SQLite 并发结果描述成 PG 实测。

- 扩展侧栏回执查询直连回归、扩展构建和离线 unit gate 通过。
