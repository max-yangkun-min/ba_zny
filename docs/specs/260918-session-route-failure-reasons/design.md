# 会话路由失败原因可分辨与一次重试

关联 #2859；相关但不关闭 #2858。①"重建一条路由踢掉同 sid 其他会话"与②"并发建连留孤儿"已由 #2856（Closes #2855）修掉，本设计只覆盖仍未解决的③失败原因不可分辨与④断链不自愈。

## 现场与边界

`#2858` 的采样里，跨 worker 转发失败 40 次：33 次 `socketio.exceptions.TimeoutError`（owner 30 秒没 ack）、6 次 `ConnectionError`（握手被拒或端口没人听）、1 次 `BadNamespaceError`（`_routes` 里的对象与底层连接状态对不上）。这些失败在五个调用点、七个出口共用同一句 `Session owner service unavailable`：定位时必须翻 traceback 才能分清"owner 慢"还是"owner 没了"，前者可重试、后者要重绑归属，处置完全不同。

另有一类失败不在上述统计里，但同样会污染排障：浏览器已经断开时 `_socket_auth_token` 调 `sio.get_session` 抛 `KeyError`，代码按"转发失败"记 WARNING，并且继续向一个没人收的 sid emit `system:error`（engineio 自己会再打一条 `Cannot send to sid`）。

④ 指 `socketio.AsyncClient(reconnection=False)`：上游被断后代理不自愈，必须等用户下一次 `chat:send`/`subscribe` 才重建；这期间的失败直接变成用户可见的红字。

## 设计

1. 失败原因显式建模。新增 `SessionRouteError(reason=...)` 与七个原因：`owner_timeout`（请求已发出、30 秒没 ack）、`owner_unreachable`（连接没建立起来）、`owner_rejected`（owner 明确拒绝命名空间握手）、`owner_busy`（拒绝 payload 里 `code=auth_busy`，owner 刚重启、owner 自己给了 `retry_after`）、`missing_auth_token`、`route_broken`（命名空间已断、包没发出去）、`socket_closed`（浏览器已断开）。拒绝用连接期的 `connect_error` 回调捕获，不在事后读 `client.failed_namespaces`——python-socketio 在 `connect()` 抛错前会把它清空，读到的永远是空列表。
2. ack 与日志按原因分叉。`route_failure_reply()` 给出"业务文案 + `code`"，五个调用点的 ack 与 `system:error` 都带上 `code`；日志行加 `reason=`。`message` 会原样落到会话错误提示上，面向财务/法务等非技术用户，只写"发生了什么、下一步做什么"（中文），端口、握手、凭据这类排障细节只留在 `code` 与 `SessionRouteError` 的 message 里。认不出的异常回落到通用业务文案，`code` 是新增字段，老 SDK 忽略即可。
3. 浏览器已断开不再算失败：只记 DEBUG、不 emit `system:error`，ack 里带 `code=socket_closed`（对端已断，实际无人接收）。
4. 断链重试一次。只有"确定没送达 owner"的失败才重试：`route_broken`（emit 在命名空间检查处就抛，包没出去）、`owner_unreachable`（connect 就没成功）与 `owner_busy`（owner 说自己稍后就好）。重试前只摘掉自己这一代坏路由（`_drop_failed_route` 按对象身份判定；建连失败的那一代由 `_ensure_route` 按 task 身份注销），下一轮重新建连，等价于④要求的上游自愈。**不能整段 `unsubscribe`**：订阅与队列请求同时到达时两个调用方共享同一次建连，后重试的一方会把前一方刚发布的新一代 task pop 掉并 cancel，前一方吃到未捕获的 `CancelledError`。`owner_timeout` 不重试：owner 可能已经收到并开始执行，重发 `chat:send` 这类非幂等命令会让它跑两遍；超时改为把 `code=owner_timeout` 交给 SDK 由用户决定重试。
5. 重试不越调用方预算，且预算在整次尝试内共享。`_call` 按入口取 deadline（`session:subscribe` 5 秒、队列命令 10 秒、其余 30 秒）。**建连 `wait_timeout`、等路由锁、内部订阅、owner 调用每一步都现取“还剩多少”，而不是各自预取一个满额超时**：三处各拿一次 10 秒的话，队列请求最坏能跑 30 秒，远超 SDK 丢弃 ack 的时刻。预算耗尽以 `owner_timeout` 结束，不再硬等。`owner_busy` 按 owner 给的 `retry_after` 等待，等待同样计入预算。
6. 不动连接 key（仍是 `(sid, session_id)`）、不动 `session_service_routes` 归属语义、不动对外事件格式。
7. `code` 贯通 SDK。`AgentSessionEvents.error` 增加可选 `code`，`hub` 把 `system:error.code` 透传进去；ack 失败抛 `AgentSessionError`（带 `code`）。**“订阅失败也发 `error` 事件”只对发送期间成立**：服务端订阅路径只回失败 ack、不发 `system:error`，而首次 `SessionHub.connect()` 的订阅失败会让 `connect()` 直接拒绝并释放实例，走不到 emitter——那条路径上调用方只能观察到 rejected promise，拿 `AgentSessionError.code`。队列命令的 `QueueOperationResult` 同样透出 `code`。`system:error` 的 schema 本来就允许 `code`，类型不用改。同一失败既走 `system:error` 又回失败 ack 时只投递一次（按代际号去重，避免静音后续真实失败）。

## 验收证据

- 单测：断链（`BadNamespaceError`）后重建一条连接并重发一次请求；`owner_timeout` 只发一次、不新建连接；`owner_unreachable` 重试一次后成功；七个原因在 ack 里 `code` 互不相同且文案互不相同、不出现排障术语；未识别异常回落通用业务文案；`get_session` 抛 `KeyError` 时判定为 `socket_closed` 且不残留路由；两个调用方共享坏路由并发重试时，后一方不取消前一方的重连（回退成 `unsubscribe` 会复现 `CancelledError`）；`auth_busy` 保留 `retry_after` 且重试等待不超过调用方预算；建连、订阅、owner 调用共用同一 deadline（建连花掉 3 秒后，队列命令的后续步骤只拿到 7 秒）。
- SDK 单测：`system:error` 的 `code` 进 `error` 事件；`chat:send` ack 失败时 `error` 事件带 `code` 且聊天流保留业务文案；`AgentSessionError` 进入公共面报告与 README。
- 调用点单测：`chat:send` 转发失败时 ack 与 `system:error` 带对应 `code`；`socket_closed` 时既不发 `system:error` 也不记 WARNING。
- 本地回归：`tests/test_server_socketio_handlers.py tests/test_socketio_session_route_proxy.py tests/test_socketio_handlers_helpers.py tests/test_session_message_queue.py` 118 passed / 1 skipped（process 用例单独跑）；`ruff check`、`git diff --check` 通过。
- 上线后按 `code` 统计各类失败占比，可与 `#2858` 的 `Session owner service unavailable` 计数对齐验证。

## 本期不做

不改会话归属倾斜、不按 worker 复用连接、不降低 30 秒 ack 超时、不给 `chat:send` 做幂等键，也不动回放投递确认（`#2743`）与回放缓存（`#1581`）。存量孤儿连接仍需随进程重启回收。
