# 实施与证据

本期开发在一个 PR #3595 中交付，按子任务分 commit。以下区分代码完成与部署验收，不能把后者算成已完成。

- [x] 1. Go 持久输入接收、请求对账，接通既有 HTTP/Socket 消费链。
- [x] 2. Go 队列领域与运行控制，保留事务、版本和 attempt 语义。
- [x] 3. 运行准备及 Context 解除 Python owner 依赖，查询通过现有 Go 内部入口分配。
- [x] 4. 执行收尾、后台触发与启动恢复由 Go 生命周期驱动。
- [x] 5. 回放、native 的现有运行/取消能力通过稳定 capability worker 寻址。
- [x] 6. 退出全部固定归属读写与缓存；保留存量数据。
- [ ] 7. 整体验收：本地真实进程及 SDK 验证已执行；preview-app 部署和各产品浏览器验收尚未执行。

| 项目 | 实现 | 证据 |
| --- | --- | --- |
| 持久队列/对账 | `host/chatqueue`、`server/chat_queue*` | 事务/幂等/领取/补偿回归；真实 WS 与 Redis 命令回归 |
| PostgreSQL | 原表、同一 advisory lock 顺序 | `go test -race ./ba/internal/server -run TestPostgresQueueConcurrentReceiversAndReceiptSettlement -v -count=1` 在隔离 PG16 通过；20 个并发接收者、真实 consumer 结算、旧补偿失效 |
| 服务重启重投 | `chat_queue_dispatch` | 重建 dispatcher 后 Redis 两次投递保持同 run/item ID，真正 Go loop 模型只执行一次、用户历史只写一次 |
| 慢准备取消/原始输入拒绝 | `chat_runtime`、`runner_queue` | 同一公开 WS 上先 send 后 stop；无运行发布、Context 精确清理；真实 Go admission 拒绝按原请求 ID 通知 |
| Python 查询池 | `runner/serverapi/workers`、Go 内部入口 | 退役端口后流式上传成功；收到请求再断响应不重放；Go API 与设备能力不进入普通池 |
| 固定路由退出 | `session_capability`、Python capability/恢复 | 持久旧地址不可达仍能访问；HTTP/socket 同一 native/replay 判定；旧表不再有生产消费者 |
| 多进程拓扑 | `test_go_session_topology_process.py` | 8 个独立 Python 进程与真实 Go gateway/queue/loop/history；8→1、1→8、8→4、原进程退出与重建，丢失 ACK 的 pending 原请求重试不重复执行；运行中缩到 4 个 worker 时 runner 租约与模型调用数保持不变。外部模型/工具/provisioning 用本地 provider |
| SDK/控制 | replay/checkpoint/answer process tests | `uv run pytest --run-process -q -n 0 --timeout=120 tests/test_replay_public_lifecycle.py tests/test_runner_checkpoint_process.py tests/test_runner_answer_process.py`：31 passed；与拓扑用例合跑为 32 passed，包含实际 agent-client 调用 |
| Python 性能边界 | 短查询使用 to_thread，origin 原子文件 | 取消三个 Python 长 HTTP 维护驱动；跨 worker origin 本地 2000 次文件读 median 15.62µs / p99 18.58µs，均在既有线程查询内，非产品端到端吞吐证明 |

Go 全包回归 `go test ./ba/...` 通过；相关 Python 回归 210 passed。合并最新 main 后 Go 全包再次通过；Python 全量 6926 passed / 378 skipped / 2 failed，两个失败在独立 main 工作树复现（#3605，macOS 复制系统二进制及 /etc 符号链接假设）。串行例外 1 passed；验证 7307 个用例在 6 分片的并集无重复、无遗漏，另加 1 个串行用例。耗时基线通过实际 clean-durations 刷新，不手改数值。最终 head 的 CI/review 以 PR #3595 的最新状态为准。

早期实现 commit：`2f3699478` 领域、`97f82cb45` 首批 Socket、`72107e29d` 取消与授权、`83f1e6960` 生命周期、`a580c515e` append/PreparedSend、`5f1a4c9f8` deliver/state、`617e58032` 调度/恢复、`49a0ae9ff` 普通 send/stop/compact。`69462b3a4` 退出归属/查询池、`7f612a246` 修复重建 heartbeat、`07a6cf89e` 统一 raw 入队 Context 登记。

## Review 边界

P1 position、回答持久化后的原 run ID 重试，以及 P2 授权顺序、raw 入队 Context 与 busy send 的 origin 刷新和参数校验已修复。瞬时 UI 错误通知的可靠恢复不是持久输入回执；旧 raw 路径的结果查询另记 #3606，不在本 PR 增加 outbox/schema。

## 发布后尚需的证据

preview-app 的实际镜像/进程拓扑、原故障旧会话、HTTP/Socket 日志及 runner 租约/历史；内置 Web、扩展、嵌入 SDK/PA 的实际浏览器发送与重连。当前没有部署授权和发布 tag，不操作线上。#2789 保持 `Related to`，不提前关闭。
