# 本地验证记录

日期：2026-10-26。BA 代码提交 `94a25f3e9`；交付分支从原飞书 PR head `6a103322d` 接入同一变更，合入主线 `c5e55b48c` 后提交为 `749e39b1b`。原集成分支中 14 个非飞书工作流文件未带入本 PR。SW 实现提交 `7b38c98`，与当前 main 合并并补充说明后为 `ddf7845`；后续审计编号修正另列提交。

## 实现与验证对应

| 约定 | 实现归属 | 已执行验证 |
| --- | --- | --- |
| SW 是平台凭据唯一权威 | SW internal/feishu；BA host/feishu 仅绑定 | AES-GCM、缺失密钥、真实 Core.Close/Open 重启、平台账号核验、跨用户连接 |
| 用户 PAT 服务端使用 | BA user_pat.go、managed admission；SW /mcp | JWT / web-session 取得长期 PAT 且 subject 相同；拒绝漂移、网页会话 PAT、跨用户、重定向和超限响应；已建立 MCP 客户端下一请求仍执行撤销校验 |
| 部分授权与取消 | SW capability / authorization；共享 DeviceConnection | 应用注册后直接本人授权先查询用户身份 scopes；缺失组与未知状态不盲发；换码成功后资料请求失败可恢复；取消保留已有效能力 |
| 默认机器人、所选能力门禁 | BA CheckTool / 固定参数；SW tools | 真实 HTTP MCP，PAT 仅 Header、connection_id 隐藏并服务端注入；实际 chat_mode、消息所属会话核对；不切换本人发送 |
| BA 停用不删除 SW | BA Broker.Disconnect | 停用、旧连接池、迟到授权和 SW 404 / 503 分别覆盖；重新启用必须显式 finish |
| 发送幂等与部分读取 | SW tools / operations | 429 原标识恢复、未知发送不重发、已发送工作台补存；搜索真时间过滤，单条不可读不影响整页 |
| PA 订阅与任务关联 | SW core/pa、PA event-payload/push/store | HTTP 校验、SQLite 往返、稳定去重；五项连接/订阅/回复/线程标识白名单进入 Context；raw 不能伪造归属 |
| 可排查的授权和投递 | SW 审计/通道日志；BA/PA/SW UI | 日志脱敏、审计写失败阻止平台动作；runtime 显示通道、最后事件、投递及尝试；浏览器核验草稿、失败保留和持久审计 |

## 自动化与构建

- BA `go test ./internal/host/feishu ./internal/host/sessionmcp ./internal/server` 通过，合入最新 main 后再次通过；核心新增用例 `-race` 与三包 `go vet` 通过。
- SDK / agent-react 全包测试通过；PA 实现基线全量 192 项通过。合入最新 main 后 PA 全量 204 项、共享飞书与账号组件 27 项再次通过，具体线上结果以交付 PR checks 为准。
- SDK、React、PA 与 BA Web 类型检查和生产前端/服务 bundle 构建通过；全 web workspace 类型检查通过。公共 API 报告与 REST 生成类型检查通过，构建总体积和首屏依赖门禁通过。
- Python `tests/test_cluster_nginx_config.py tests/test_grpc_cli_assets.py`：43 passed，18 个既有环境跳过。涉及的两个沙盒资源文件 ruff 通过；提交 hook 完整编译 544 个原生模块，合入 main 后再次执行完整编译通过。
- SW `go vet ./...` 通过。合入 main 后 `go test -race ./... -skip '^TestHookBootstrapPublishFreezeAndHTTPDelivery$'` 全包通过；仅排除本机 macOS Python Hook 资源限制用例，已在未修改的 `a1faf458848fe7333df841c11beb507c9648916f` 干净 worktree 复现同一失败，Linux CI 不排除。
- SW `npm run build --prefix web` 通过。BA/PA 共享界面在模拟响应下验证桌面与 390px 窄屏；SW 使用隔离本地 core 数据库验证实际管理 API 与页面，未访问真实飞书授权接口。

## 未验证与存量边界

没有发布镜像或部署。真实飞书扫码、企业权限审批、版本发布、目标可用范围、真实消息收发与 PA 自主续接没有在本轮验收。

旧 BA 加密平台凭据不再参与执行，未交互的旧行不自动迁移；重新建立 SW 绑定时替换旧状态。旧 SW 导入接口返回 410。现有授权需要通过 SW 新流程重新接入，不能声称已无缝迁移。

当前每用户复用一个 SW 管理的飞书机器人连接；既有 SW 本人 CLI 账号保留。本人发送与本人已读查询本期未开放。SW 与 BA / PA 的凭据、消息和订阅有独立生命周期，不把源码/自动化验证当作客户验收。
