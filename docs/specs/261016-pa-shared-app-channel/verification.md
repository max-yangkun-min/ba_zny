# 验证记录

基线 #3673，交付 #3675。2026-10-16 本机验证。

## 跨语言集成

使用真实 Go Gateway、Gorilla WebSocket、Redis PubSub 协议（miniredis）和构建后的公开 agent-client。独立的第二个 apprpc Gateway 发起工具调用，覆盖跨实例路由。Python 业务 bootstrap、会话历史和工具业务响应由 fixture 提供，模型和沙盒未参与。

```sh
cd ba
go build -o /tmp/ba-application-fixture ./internal/socketiogateway/testdata/application
cd ../web
pnpm --filter @blade-hq/agent-client build
node packages/agent-client/scripts/test-application-channel.mjs /tmp/ba-application-fixture 100
node packages/agent-client/scripts/test-application-channel.mjs /tmp/ba-application-fixture 200
```

| 用户 | 工具来源 | 应用 WebSocket | 工具 PubSub 会话 | 并发工具回调 P95 | Node event loop P99 |
| --- | --- | --- | --- | --- | --- |
| 100 | 200 | 2 | 2 | 15.6 ms | 17.9 ms |
| 200 | 400 | 2 | 2 | 32.6 ms | 30.4 ms |

两轮全部调用成功；数值为单次本机样本。工具延迟包含测试 HTTP、Redis 路由和 SDK 回调。总 Redis 连接采样为 13，包含业务命令池与调用回复订阅；并非每个用户建立一个 Redis 连接。样本验证传输层连接数和分流，并不代表模型推理、沙盒或生产吞吐容量。

覆盖缓存 100 个闲置过期凭据时票据请求数保持两次（首次 503 加重试成功），首次票据 503 和物理通道建立后的用户鉴权 503 下纯状态订阅自动恢复、无 ACK 事件的 system:error 通知（包含请求槽饱和）、用户回调抛错后后续监听器与其他用户继续接收事件、同名工具来源的用户隔离、越权会话拒绝、SDK 初始历史与队列、原始 turn:events 流式与 REST 历史投影一致、慢用户隔离、并发工具回调、取消传递、物理断线后的订阅/来源恢复、业务与工具动作不重放、真实 token 更新、单用户退出以及实例关闭后的资源归零。100 用户版本纳入 Personal Agent CI。

## 回归

- `cd ba && go test -race ./internal/socketiogateway ./internal/apprpc ./internal/admission ./internal/server`：通过；额外新增鉴权准入超时的可重试错误映射、写入失败结束 RPC 会话、单来源取消期间发送失败仍保留其他来源、工具 RPC 会话结束后关闭物理通道、连续无效绑定不留用户、退出移除用户、共享来源结果隔离、应用票据/身份绑定、ACK 归属、物理断开清理的回归用例。
- `cd ba && go vet ./internal/socketiogateway ./internal/apprpc ./internal/server`：通过。
- `uv run pytest -q tests/test_cluster_nginx_config.py`：41 passed、18 skipped（宿主未提供 nginx）；Go server 的 ownership 矩阵通过。
- `cd ba && make routes`：同步 nginx 生成文件。
- `cd web && pnpm --filter @blade-hq/agent-client test`：657 passed、2 skipped。
- SDK typecheck、Biome、公共 API 报告校验：通过；新增晚到绑定遇到退出、来源释放和保留工具来源的三种生命周期回归。
- `cd web && pnpm --filter @agent/personal-agent... build` 与 PA 测试：通过，120 passed。
- `cd web && pnpm --filter @agent/web... build`：通过，覆盖普通 SDK 的 Web 消费链。

## 交付边界

本 PR 完整交付应用共享通道及 PA 接线；BA 保留每用户逻辑会话和原 ACL，用户增长带来的领域状态仍随实际会话数量增长。没有新增环境变量或版本握手。发布与部署独立执行，升级时先更新 BA，再运行含新 SDK 的 PA。
