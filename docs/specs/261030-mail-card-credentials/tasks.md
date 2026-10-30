# 实施与验收记录

- [x] 扫描 SDK、内置 Web、PA 设置与对话、扩展和嵌入式消费链。
- [x] SW 新增 PAT JSON 凭据接口并删除网页链路，同步使用说明。
- [x] BA Broker 与 SDK 增加凭据动作，保护本地状态和错误边界。
- [x] 共享表单与 PA 卡片校验接线，保留订阅与连接管理操作。
- [x] 完成全部指定验收、差异复查和本地小步提交。

不 push、不建 PR，不修改 docs/specs/261015-connector-in-chat/。

## 实际验收（2026-10-30）

Go 命令使用本机已安装的 Go 1.26.4。SW 与 BA 均在 feat/mail-card-credentials 分支，基于各自本地 main；未 push、未建 PR。

| 目录 | 命令 | 结果 |
| --- | --- | --- |
| SW | `go vet ./...` | 通过 |
| SW | `go test -race ./internal/mail ./internal/server ./internal/managedfeishu ./internal/connectors` | 全部通过 |
| SW | `go test -race ./pkg/core -skip '^TestHookBootstrapPublishFreezeAndHTTPDelivery$'` | 通过，按要求排除指定用例 |
| BA/ba | `go test ./internal/host/... ./internal/server/...` | 全部通过 |
| BA/ba | `go vet ./...` | 通过 |
| BA/ba | `go test ./internal/accesslog` | 额外验证通过，凭据 body 不进访问日志 |
| BA/web | `pnpm install` | 通过，锁文件未改变 |
| BA/web | `pnpm -r typecheck` | 全部通过，含扩展、PA 与 SDK |
| BA/web | `pnpm lint` | 0 error；20 条 warning 均位于未修改文件 |
| BA/web | `pnpm --filter @blade-hq/agent-client test` | 717 通过、2 跳过 |
| BA/web | `pnpm --filter @blade-hq/agent-react test` | 914 通过、21 跳过 |
| BA/web | `pnpm --filter @agent/personal-agent test` | 350 通过 |
| BA/web | `pnpm --filter @agent/web build` | 通过 |
| BA/web | `pnpm --filter @agent/personal-agent build` | 通过 |
| BA/web | `pnpm --filter @blade/browser-extension build` | 额外验证通过 |
| BA/web | `node scripts/public-api-report.mjs packages/agent-client --check` | 公开类型报告一致 |

构建有大体积 chunk 提示，没有构建错误。组件测试覆盖 QQ/网易、设置/聊天两种共享列表、PA 对话卡片 request=true、凭据提交与 messageId、业务错误、授权失效重填、加载态、成功清空状态、暂停不隐式恢复与卸载。

PA 的真实 Fastify/tRPC 测试核对跨用户/卡片连接器/已完成/原任务失效拒绝、输入限长、业务及未知错误、非法 JSON，以及消息和 SQLite/WAL 不保存授权码；实际请求日志不含测试授权码。BA HTTP 测试核对新建 → PUT → 启用、SW 失败不启用、错误重连保留原绑定、状态/错误/日志不含授权码。SW HTTP 测试同时覆盖错误授权码不覆盖有效邮箱、旧路由移除和现有收信推送流程。

## 扫描结果与未验证边界

已按用户给出的字段与文案执行跨仓库 rg，排除 node_modules、dist 与历史 docs/specs。managedAuthorizationURL 与两条旧邮箱按钮文案无命中。邮箱生产链路不再使用 authorization_url；完整扫描仍有 97 行，来自飞书/钉钉等其他授权链路、共享公开类型与测试，不能把它们作为邮箱网页残留删除。

未使用真实 QQ/网易授权码，未做真实邮箱、线上 SW/BA/PA 的联合连接及浏览器扩展实机操作。没有部署或发布。新版本需要配套使用 SW 的 PUT 接口；旧网页已删除，不提供兼容链路。现有新实例替换规则会使重连成功后的 connection_id 改变，原订阅须在新连接按需重新接入。
