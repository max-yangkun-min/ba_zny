# SDK 取消收尾与定向停止回执

Related to #3229。仅修正 TypeScript headless 与 Python Socket transport 的取消收尾，不修改 server 协议、Go 执行模型或公开取消 API。

## 统一不变量

一次调用只停止 `chat:send` ACK 分配给它的运行；每个 ticket 至多创建一次有界 `chat:stop` 回执操作。所有收尾入口加入同一操作，不把「已 emit」当作「投递已确认」。操作开始时同步取得同会话订阅的持有权，直到 ACK、断线或截止时间后才释放。最后一个持有者才 unsubscribe。

这不是可选优化：server 的 session-owner proxy 在 unsubscribe 时立即移除 route、取消连接准备并断开上游，不等待在途调用的锁。先发 stop、紧接着 unsubscribe，仍可能破坏 stop 回执通道。迟到 send ACK 与收尾截止时间在同一轮事件循环相遇时，也必须先取得 stop 的持有权，再允许其他调用结束。

## 决策表

| 已知事实 | 停止与收尾 |
|---|---|
| 纯观察订阅、明确拒绝的 send、已匹配的终态 | 不发 stop，释放自身持有权 |
| 取消时已有 accepted ticket | 发一次携带 session_id/chat_run_id 的 stop，等待剩余预算内的 ACK |
| 取消时尚无 send ACK | 在同一收尾预算内等真实 ACK；不猜目标、不发 session-wide stop |
| ACK 为 stopping/stopped/idle/done/interrupted | 接受投递反馈；没有承诺 Go 已持久化终态或所有工具已经退出 |
| 原生 ACK 没有 chat_run_id | Socket.IO 已按请求关联，可接受；显式提供其他 ID 则不确认 |
| 错误、未知状态、无 ACK、畸形/矛盾 ACK、断线或 emit 失败 | 明确报告停止未确认，保留调用方原来的超时/取消/业务错误 |
| 截止后确实收到 accepted ticket，原连接仍可用，尚未尝试 stop | 同步取得临时持有权，走相同缓存操作，最多一次有界后台停止 |
| 已尝试 stop，但结果不明 | 不重试。一次 StopRun 会生成新的 command UUID，不是去重请求协议 |
| 多个同会话调用或重复 close | 并行启动独立 ticket 的收尾，加入各自缓存操作；不能提前释放其他调用的 route |

## 时间边界

初始取消收尾使用**一个总计 35 秒的截止时间**，覆盖等待 send ACK 和 stop ACK；第 34 秒取得 ticket 后只剩约 1 秒。已知 ticket 直接使用剩余预算。多条流并行收尾，不按流累加 35 秒。Python 等 send ACK 时还保留原发送 ACK 的截止时间，不延长已耗尽的发送等待。

35 秒沿用已有 SDK stop 约定，覆盖 owner proxy 的 30 秒调用预算。配置的运行超时仍表示本次运行等待已到期，但原异常可能在额外、最多 35 秒的收尾之后返回；不静默增加另一段 35 秒等待，不等待 durable terminal。

已返回未确认结果后，只有在**原连接仍可用且真实观察到迟到 ticket**时，才能进行尚未发生过的那一次后台 stop。它最多使用 35 秒（若原取消截止时间仍有效则使用剩余预算），持有并最终释放自己的临时订阅。不会为未知 ticket 保活或重连，不保证断开后还能收到迟到 ACK，不重试已尝试过的停止，不改变已经返回的原超时/取消结论。

## 调用方可见结果

- TypeScript 保留原 `HeadlessError` 对象、message 和已有 detail；可写 detail 增加 `stop_delivery`，记录阶段、目标及已确认/未确认反馈。未确认结果输出 console warning；调用方冻结 detail 时不抛出第二个错误。迟到反馈可更新诊断，不能改写已结算结果。
- Python 保留原 `TimeoutError` / `CancelledError` / `BladeChatError` 及原消息。停止不确定性由 `blade_agent_kit._socket` 以 **WARNING** 级别报告，包含 session、已知 run 与拒绝/超时/断线原因；默认 Python logging 会输出到 stderr。显式流 `close()` 与 `client.close()` 仍返回 None；不把收尾失败替换成新的异常。调用方可通过正常 logging handler 收集警告。
- `stopping` 是命令入队反馈。worker 尚未执行、原生 daemon 取消失败等情形仍可能未结束；SDK 不报告「运行已停止」。

## 验证边界

两端矩阵覆盖正常/原生 ACK、拒绝、畸形或错误运行 ID、缺失 ACK、断线、显式及重复 close、迟到 send ACK、同会话 peer、发送截止与总收尾截止的同步持有权交接。实际 Socket.IO server/client 验证先 ACK 后最终 unsubscribe、共享关闭、失败警告与有界等待。最终包同时保存基线失败与修复后的完整 SDK 套件结果、typecheck/lint 记录和独立生命周期复核。

真实 Socket.IO 验证使用本机受控服务，不冒充部署中的 Go owner proxy/Redis/工具停止验证。完整 monorepo 与需要额外跨语言产物的测试按各自条件单独报告。
