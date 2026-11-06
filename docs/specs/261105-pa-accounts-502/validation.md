# #4298：子账号读取失败诊断与响应边界

工作基线 `origin/main` / `7d1b9bb1a`，独立 worktree `pa-accounts-502`、分支 `fix/pa-accounts-502`。先在 GET /api/accounts 的 catch 补不含凭据的分阶段日志，再复现、写失败测试、修复。用户保留 push 与开 PR，本轮只提交本地；78 仅只读取证，没有改动容器、compose、数据库或部署。

## 根因与现场证据

[最小只读响应形状](evidence/78-readonly-response-shape.json)不含令牌、完整上游页面或私有用户资料。

78 的 `/api/auth/subaccounts` 确实返回 200，但这不代表子账号接口成功：Content-Type 被 BA 标为 application/json，实际 3902 字符正文以 `<!doctype html>` 开头，标题为 Blade Auth。真实 SDK 因 Response.json 抛 SyntaxError；PA 的 catch 把异常吞掉，统一返回 502 且没有日志。

直接只读访问 OAuth `:19100/api/v1/subaccounts` 也返回相同长度的 Blade Auth 页面（200、text/html），说明 BA 正在转发 OAuth 的前端 fallback。PA 的 subaccounts 表字段正确，主账号 profile 是有效 JSON 对象，没有发现本地库故障。[#4284](https://github.com/blade-hq/blade-agent/pull/4284) 明确要求 [OAuth #226](https://github.com/blade-hq/blade-oauth/pull/226) 接口先上线；#226 已合并，但 78 当前 OAuth beta.6 的运行响应尚不具备该接口行为。

因此，真正恢复子账号列表需要把具有该接口的 OAuth 版本部署到环境；本补丁不会让缺接口的上游凭空变得可用，也不返回假空列表。78 当前 502 未被本地补丁消除，不宣称线上修复完成。

## 修法与覆盖

- PA：GET /api/accounts 日志记录 stage（ba/local）、step（fetch/selection/profile）、错误类型，以及 BladeApiError 的 HTTP 状态；不记录错误对象、message、stack、响应正文、请求头、cookie 或令牌。继续使用既有 request logger 关联请求。上游失败返回 502“账号服务暂时不可用，请稍后重试”，本地处理失败返回 500“子账号资料暂时无法读取，请重试”。正常空列表与账号归属不变。
- BA：子账号透传路由在回包前校验正文为有效 JSON；OAuth 的 HTML fallback 不再作为 200 application/json 成功响应传出，而是返回 502 与安全业务文案、no-store。日志只记录上游 HTTP 状态，不包含正文或凭据。现有大小、超时、固定路径、用户凭据核验与不转发 Cookie 的边界保留。
- 不改 SDK 契约，不新增版本握手/部署版本检查，不改 OAuth、不做 schema 迁移，也不改变创建/切换账号的授权与执行行为。
- coverage：检查 PA 头像菜单 → GET /api/accounts → 公开 SDK auth.subaccounts → BA 子账号代理 → OAuth；同一 Go 代理还服务创建与 credential 路径，原凭据转发测试保留。内置 Web/扩展不消费 PA 账号菜单，本补丁不改变共享 SDK 运行时。#4132 仅涉及原有 owner/actor 隔离（I5）与已有账号切换边界，沿用 accounts.test.ts；不改变输入消费、提问、工具、消息/附件发布、实时/历史协议，未宣称 I1–I5 真实整体验收通过。

## 先失败再修复

- Go 新测试复现 OAuth 200 HTML：旧实现实跑返回 200 + HTML，预期 502，失败后才加 JSON 正文校验。修复后新测试与原固定路径/凭据用例通过，且无上游页面泄露、错误 no-store。
- PA 使用真实 BladeClient 和临时 SQLite，通过 fetch 边界提供与 78 同形状的 200 HTML，实际触发 SDK JSON 解析异常，不直接伪造 subaccounts 方法抛错。针对上游 HTML、HTTP 503 含假令牌、本地 profile 异常、正常空列表四项测试，初版诊断日志上实跑 1 通过 / 3 失败后补全修复。绿测确认 stage/step/状态正确，假令牌和上游页面均不进日志。
- 原账号切换回归与新增错误用例共 5 项通过，保留主/子身份、Cookie 更新、资料和文件隔离行为。

## 最终验证

- PA：`pnpm exec tsx --test --test-concurrency=1 tests/*.test.ts`，418 项全部通过；`pnpm typecheck`、`pnpm build` 通过。
- Go：`/opt/homebrew/bin/go test ./internal/server/... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'` 通过；单独 `go test ./internal/db` 通过；`go build -o /private/tmp/pa-accounts-502/ba ./cmd/ba` 通过。工具链 Go 1.26.4。
- 端口例外沿用用户已确认的基线失败，仅排除此已知用例，不重复深挖。本次没有数据库 schema/迁移或 Python 变更，不宣称生产 PostgreSQL、完整 Python 或真实 OAuth 子账号创建/切换端到端通过。
- SDK 未改代码/公开契约，未重跑其全量测试；PA 测试实际消费公开 SDK，覆盖 SDK 对 HTML 的解析异常。代码变更均在独立分支，未污染 S6 分支。没有 push、开 PR 或部署。
