# A6 验收记录：Go 自主鉴权链的故障隔离与容量

对应 [A6 #2467](https://github.com/blade-hq/blade-agent/issues/2467)，主项 [#2461](https://github.com/blade-hq/blade-agent/issues/2461)，验收定义见[行为契约 §8.1](behavior-contract.md)。

**这份记录是什么**：在固定组合版本上，把契约 §8.1 的验收目标落成仓库里可复跑的测试，并记录这台机器上的实测数字。

**这份记录不是什么**：不是生产切流证明。真实 nginx/compose 分流、真实内网 OAuth 部署、内置 Web 与 SDK 客户端冒烟都不在本轮，见下面「未验证」。契约 §8.2 要求切流前同时具备 A6 通过与部署授权，本记录只解决前一半。

## 固定组合

| 项 | 值 |
| --- | --- |
| Go SDK | `github.com/blade-hq/blade-oauth/sdk/go v0.4.19` |
| Go 工具链 | go1.26.1 darwin/arm64 |
| 机器 | Apple M4 Pro，12 核，48 GB，macOS 15.7.4 |
| 数据库 | SQLite（modernc v1.44.3，WAL）；PostgreSQL 16 |
| 鉴权上游 | 进程外 HTTP 假 blade-oauth：JWKS、`/api/v1/pat/userinfo`、`/oauth/introspect` |

p99 只在这台机器上成立，换机器必须重跑，不能直接引用。

## 怎么复跑

```bash
cd ba
go test ./internal/server/ -run TestAcceptance     # 秒级，进默认 go test ./...
make acceptance                                    # 加上 60 秒热请求与 10 秒失效
BLADE_TEST_POSTGRES_URL=postgresql://user:pass@host:5432/db make acceptance   # 再加 PG
BLADE_TEST_HOT_DURATION=8s make acceptance         # 只用于调试测试本身，不能记进验收
```

测试位置：`ba/internal/server/auth_acceptance_test.go`（秒级）与 `ba/internal/server/auth_capacity_test.go`（`//go:build acceptance`）。

两个文件里的链、SDK verifier、落地事务、准入 wrapper 和路由表都是正式实现，只有 blade-oauth 和 license 服务换成本地 HTTP 服务——它们是被测对象的外部依赖，不是被测对象本身。

## §8.1 逐项结果

| 用例组 | 目标 | 证据 | 实测 |
| --- | --- | --- | --- |
| 故障隔离 | Python 阻塞期间 whoami 调用数为 0，已有/首次/冷缓存用户均覆盖 | `TestAcceptanceIdentityNeverWaitsForPython` | 3 类用户全部 200，whoami = 0；对照组（仍走桥的 client）在同样阻塞的上游上超时失败 |
| 热请求 | 100 用户、50 RPS、≤50 在途、60 秒；成功率 ≥99.9%，p99 ≤500ms | `TestCapacityHotSessionDetail` | 3000 次请求 / 60.0 秒 = 50.0 RPS，成功率 1.0000，无积压；p50 1.27ms、p95 7.56ms、p99 8.28ms、max 12.10ms；whoami = 0 |
| 冷请求 | 20 并发首次身份在 2 秒总鉴权预算内完成 | `TestAcceptanceColdIdentitiesFinishInsideTheBudget`、`users.TestConcurrentFirstLandingsStayWithinTheRetryBudget` | 20 个全部成功并各落一个用户；**首次运行不达标，见下面「本轮修复」** |
| 失效（中央） | 健康 OAuth、默认缓存下新请求 ≤10 秒观察到撤销 | `TestCapacityCentralRevocationWithinTenSeconds` | JWT 5.05 秒、PAT 5.05 秒 |
| 失效（本地） | 本地 key 撤销下一次请求生效 | `TestAcceptanceLocalKeyRevocationAppliesImmediately` | 下一次请求即 401，且该凭证确实经过了中央验证 |
| 失效（exp/容忍） | exp 与 30 秒时钟容忍边界 | `TestAcceptanceExpiryToleranceMatchesPython` | 过期 10 秒仍接受，过期 5 分钟拒绝 |
| 取消与过载 | 取消 1 秒内释放且不影响其他等待者；429/503 带 Retry-After 且不误清 Cookie | `TestAcceptanceCancellationReleasesOnlyItsOwnWaiter`、`TestAcceptanceOverloadAndCookieContract` | 取消方 <1 秒返回，同 token 的另一个等待者仍拿到 200；429/503 原样透出且带 Retry-After，只有失效的 Cookie 凭证清自己的 Cookie |
| license | valid 命中/冷启动/服务不可达；不借 Python 宽限 | `TestAcceptanceLicenseGate` | 第二次请求不回源；新建 client（等价重启）+ 服务不可达 = 403，且不清登录 Cookie |
| 身份事务（SQLite） | 并发首次、同名、绑定缺用户、回滚、快路径 | `users` 包既有用例 + 本轮新增并发用例 | 通过 |
| 身份事务（PG） | 同上，在真实 PostgreSQL 上 | `TestCapacityPostgresIdentityTransactions` | 20 并发同 subject 收敛到一行一绑定；sub 与既有 BA ID 撞名不抢号；绑定缺用户按原 ID 恢复；无变化走只读快路径（123µs） |
| 身份事务（混合语言） | Python 与 Go 并发落地同一批 subject | `TestCapacityMixedLanguageLanding` | SQLite 通过（两个方向 + 并发 3 个新 subject，各一行一绑定、两侧 ID 相同）；PG 未跑通，见「未验证」 |
| 凭证与入口 | P1–P7 的选择、失效与来源规则 | `internal/auth` 既有用例（`TestCredentialSources`、`TestMalformedQueryCannotSwitchToCookie`、`TestPATWebSessionAndExpiry` 等）+ 链上的 `TestLocalChainHonoursTheQueryTokenOptIn`、`TestLocalChainDoesNotFallBackFromAFailedExplicitCredential` | 通过 |
| 离线与开发 | mock 双用户互认；正式构建不能启用开发旁路 | `auth.TestPythonMockJWT`、`license.TestProductionBuildHasNoUnlock`、`TestBuildLocalAuthChainAssemblesAWorkingChain` | 通过 |

## 本轮修复：20 并发首次身份会撞满写事务重试预算

冷请求用例第一次跑就失败，返回 `503 {"detail":"user database is busy"}`，不是超时。原因是 `users.Store.Resolve` 的退避没有抖动：20 个首次身份同时抢一把 SQLite 写锁，输的那批在同一时刻一起醒来再撞一次，8 次重试在 500ms 预算内被耗光。

修法是给退避加抖动（`ba/internal/host/users/store.go`），契约 §3.1 的「最多 8 次、不超过剩余预算与 500ms 的较小值、短退避」全部保持不变。`users.TestConcurrentFirstLandingsStayWithinTheRetryBudget` 钉住它——去掉抖动该用例必然失败（已验证）。

这条记进来是因为它正是 A6 存在的理由：这个失败只在 20 个**首次**身份同时到达时出现，任何单请求测试和任何热路径压测都看不到它。

## 未验证

- **真实 nginx + compose 分流**：路径/方法归属、Origin/Cookie、Retry-After、Socket.IO fallback、内部路径屏蔽未实测。现有静态保障是 `docker/runtime/blade-agent-go-routes.conf` 由 Go 路由表生成且 CI 校验无漂移，以及 `server_test.go` 的生成器用例；这不等于跑过一次真实分流。
- **真实内网 OAuth 部署**：本轮的 blade-oauth 是本地 HTTP 假实现，协议形状对齐但不是真实部署。断公网 + 内网 OAuth 可达的真实模式验证仍属切流现场。
- **C1–C4 客户端冒烟**：内置 Web、agent-client/agent-react、浏览器扩展、直接下载链接未在切流开关打开的状态下跑过。
- **混合语言 × PostgreSQL**：用例已写好，但本地工作区有一个未提交的 migration（`server/alembic/versions/b7c8d9e0f1a2_port_lease_last_cwd.py`）复用了已合并 migration 的 revision id，`alembic upgrade` 直接报 revision 成环，Python 侧起不来。与本链无关，但在该文件修掉之前这一格拿不到证据。
- **长连接**：契约本就不承诺已建立的 Socket.IO 连接 10 秒内主动断开，本轮同样不测。

## 切流前置

按契约 §8.2，切流需要 A6 通过**且**获得部署授权。本记录覆盖前者中可在仓库内复跑的部分；下列事项仍需在切流现场完成：

1. 目标库只读核对：`users.id` 主键、`users.username` 唯一、`oauth_accounts(provider, provider_user_id)` 唯一约束存在，异常计数正常。
2. 确认所有共享库的 Python 写入者已升级到 D1 事务协议。
3. 有效 OAuth/Cookie 配置与 license 服务地址核对。
4. 切流后按 C1–C4 做一轮客户端冒烟，并复验真实分流。
