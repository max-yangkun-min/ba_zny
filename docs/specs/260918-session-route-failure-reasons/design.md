# 会话路由失败原因可分辨与一次重试

关联 #2859；相关但不关闭 #2858。①"重建一条路由踢掉同 sid 其他会话"与②"并发建连留孤儿"已由 #2856（Closes #2855）修掉，本设计只覆盖仍未解决的③失败原因不可分辨与④断链不自愈。

## 现场与边界

`#2858` 的采样里，跨 worker 转发失败 40 次：33 次 `socketio.exceptions.TimeoutError`（owner 30 秒没 ack）、6 次 `ConnectionError`（握手被拒或端口没人听）、1 次 `BadNamespaceError`（`_routes` 里的对象与底层连接状态对不上）。这些失败在五个调用点、七个出口共用同一句 `Session owner service unavailable`：定位时必须翻 traceback 才能分清"owner 慢"还是"owner 没了"，前者可重试、后者要重绑归属，处置完全不同。

另有一类失败不在上述统计里，但同样会污染排障：浏览器已经断开时 `_socket_auth_token` 调 `sio.get_session` 抛 `KeyError`，代码按"转发失败"记 WARNING，并且继续向一个没人收的 sid emit `system:error`（engineio 自己会再打一条 `Cannot send to sid`）。

④ 指 `socketio.AsyncClient(reconnection=False)`：上游被断后代理不自愈，必须等用户下一次 `chat:send`/`subscribe` 才重建；这期间的失败直接变成用户可见的红字。

## 设计

1. 失败原因显式建模。新增 `SessionRouteError(reason=...)` 与六个原因：`owner_timeout`（请求已发出、30 秒没 ack）、`owner_unreachable`（连接没建立起来）、`owner_rejected`（owner 明确拒绝命名空间握手，用 `client.failed_namespaces` 区分，不做字符串匹配）、`missing_auth_token`、`route_broken`（命名空间已断、包没发出去）、`socket_closed`（浏览器已断开）。
2. ack 与日志按原因分叉。`route_failure_reply()` 给出"不同文案 + `code`"，五个调用点的 ack 与 `system:error` 都带上 `code`；日志行加 `reason=`。认不出的异常继续回落到原文案，对外行为不变，`code` 是新增字段，老 SDK 忽略即可。
3. 浏览器已断开不再算失败：只记 DEBUG、不 emit `system:error`，ack 里带 `code=socket_closed`（对端已断，实际无人接收）。
4. 断链重试一次。只有"确定没送达 owner"的失败才重试：`route_broken`（emit 在命名空间检查处就抛，包没出去）与 `owner_unreachable`（connect 就没成功）。重试前 `unsubscribe` 掉坏路由，下一轮重新建连，等价于④要求的上游自愈。`owner_timeout` 不重试：owner 可能已经收到并开始执行，重发 `chat:send` 这类非幂等命令会让它跑两遍；超时改为把 `code=owner_timeout` 交给 SDK 由用户决定重试。
5. 不动连接 key（仍是 `(sid, session_id)`）、不动 `session_service_routes` 归属语义、不动对外事件格式。

## 验收证据

- 单测：断链（`BadNamespaceError`）后重建一条连接并重发一次请求；`owner_timeout` 只发一次、不新建连接；`owner_unreachable` 重试一次后成功；六个原因在 ack 里 `code` 互不相同且文案互不相同；未识别异常仍回落 `Session owner service unavailable`；`get_session` 抛 `KeyError` 时判定为 `socket_closed` 且不残留路由。
- 调用点单测：`chat:send` 转发失败时 ack 与 `system:error` 带对应 `code`；`socket_closed` 时既不发 `system:error` 也不记 WARNING。
- 本地回归：`tests/test_server_socketio_handlers.py tests/test_socketio_session_route_proxy.py tests/test_socketio_handlers_helpers.py tests/test_session_message_queue.py` 118 passed / 1 skipped（process 用例单独跑）；`ruff check`、`git diff --check` 通过。
- 上线后按 `code` 统计各类失败占比，可与 `#2858` 的 `Session owner service unavailable` 计数对齐验证。

## 本期不做

不改会话归属倾斜、不按 worker 复用连接、不降低 30 秒 ack 超时、不给 `chat:send` 做幂等键，也不动回放投递确认（`#2743`）与回放缓存（`#1581`）。存量孤儿连接仍需随进程重启回收。
