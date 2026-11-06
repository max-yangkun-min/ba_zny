# runner 会话并发上限接入管理员配置

关联 #4316（本次修复）与 #2718（原实现，其验收条件在 runner 迁移后失效）。本文记录回归原因、修复方案和"按人设置"的落地方式。

## 问题

管理员在「运营中心 → 运行资源」设置的 `max_active_sessions_per_user`（默认 16）当前**不生效**。

真实生效的准入是 Go runner 的 `Lease.Acquire`（`ba/internal/runner/redis.go`），它的上限来自 `--user-limit` 启动参数，默认 4，部署脚本（`start_server.sh`、`docker/runtime/entrypoint.sh`）均未传入，因此所有部署实际写死为 4。

时间线：

| 提交 | 内容 | 影响 |
|---|---|---|
| `8540683bc8` / PR #2898 | 关闭 #2718：Python `Engine._chat` 用 `sandbox_activity` 装饰器占 lease | 当时真实生效 |
| `a6a151c5ae` | 智能体运行整体切到 Go runner，删除 `engine.py` 的 `sandbox_activity` 调用 | 准入换到 Go，但另起了一套写死的 4 |

`a6a151c5ae` 之后留下的死代码：`host/.../sessions/activity_lease.py`（仅测试引用）、`engine._session_capacity_reader`（deps.py 赋值，零读取）、`session_activity_lease` 表（照常建，无人写）。

默认值也从 16 掉到 4，比 #2718 抱怨的旧硬编码 10 更严。

## 不变量

- **平台安全不变量**：跨用户隔离不变。用户级上限只影响该用户自己的准入，不能读到别人的配置，也不能借此放宽到覆盖全平台容量。
- **热路径**：准入在每次 run 开始时发生，不能每次都同步查库并阻塞。查询必须有短 TTL 缓存，且缓存未命中时的退化路径（用启动参数）是安全的。
- **降级**：配置读取失败不得拒绝执行，退回 `--user-limit` 现有语义并记录日志。反过来，配置**不能**在读取失败时被当作无限。
- **降级上限不得收紧**：`--user-limit` 是兜底值，配置生效时以配置为准。

## 方案

### 读取路径：复用 Go 直落 database 的内部 handler

`model-choice`（`ba/internal/server/chat_model.go`）已经确立了 runner 需要平台配置时的做法：Go 直接查库，暴露在 `/api/internal/runner/*` 后面由 `runnerServiceAuth` 保护。会话上限走同一模式，不新增 Python RPC，避免给 Python event loop 增加热路径负载。

新增 `POST /api/internal/runner/session-limit`，输入 `{user_id}`，输出 `{limit}`：

1. 读 `user_preferences` 中平台行 `__platform__` 的 `sandbox.resource_limits`，取 `max_active_sessions_per_user`（即现有的管理员全局设置，键沿用，不迁移）。
2. 读该用户自己的 `sandbox.resource_limits`，若存在 `max_active_sessions_per_user` 则覆盖全局值。
3. 两者都缺失或非法时返回**产品默认值 16**，与 `SessionConcurrencyLimits` 和设置页展示的值一致。返回 0 会让从未保存过配置的全新部署实际按启动参数执行，而 UI 显示 16——那正是本 issue 要修的问题本身。`--user-limit` 默认值同步为 16，只在读取失败时兜底。

读库用现成的 `ba/internal/host/userprefs.Store.Preferences`，一次查询取两个 user_id 的同一 key。

### runner 侧

`Engine.UserLimit` 从"唯一上限"改为"兜底上限"。新增 `Engine.UserLimitFor func(userID string) int`：

- 有该函数时按 user 取；返回 `<=0` 时退回 `UserLimit`。
- 四个 `StartClaim` 调用点（`run_prepare.go` 两次、`recovery_control.go`、`run_admitted.go` 的续租）统一通过一个小方法 `e.sessionLimit(userID)` 拿值，不在各处重复分支。
- 续租（`Lease.Renew`）必须用**同一个**上限，否则配置中途调低会导致正在跑的任务因续租失败而被踢出。因此 runState 在准入时把生效上限记下来，续租复用它，不重新查询。

缓存：`serverapi.Client` 侧按 user 缓 10 秒（与租约续租周期一致量级），失败不缓存、不放大重试。上限变更最坏滞后 10 秒生效，设置页文案相应改为"对之后开始的会话生效"。

缓存条数随用户总量增长而非活跃量增长，所以写入时顺带删除已过期条目。清理只在未命中时发生（每用户每个 TTL 最多一次），线性成本不落在准入热路径上。

### 按人设置

在管理员接口上加用户级覆盖，不改全局语义：

- `GET /api/admin/sandbox-limits` 继续返回全局值（现有前端不变）。
- 新增 `GET/PUT /api/admin/sandbox-limits/users/{user_id}`，读写该用户的覆盖值，PUT 传 `null` 表示清除覆盖回落到全局。
- 存储复用 `user_preferences` 的同一 key，user_id 为该用户——与全局行同表同结构，Go 侧一次查询就能拿到，不需要新表或迁移。
- 管理员鉴权复用 `_require_admin`。
- **保留标识 `__platform__` 在用户级路由上拒绝**。它与全局行共用同一个 preference key，若允许走用户接口，一次写就会替换掉全局配置并丢弃 `save_limits` 刻意保留的退役字段，传 `null` 则会直接删除全局配置。路由和 store 两层都挡：路由给出可读的 400，store 抛 `SandboxLimitsError` 防止其它调用方绕过。

用户级值同样走 `validate_limits`：正整数，`True`/`0`/负数/浮点拒绝。

### 死代码

`engine._session_concurrency_limits` / `session_concurrency_limits` / `apply_session_concurrency_limits` 与 `deps.py` 的 `_session_capacity_reader` 赋值已删除：它们在 runner 迁移后零读取点，Python 侧不留一份假的"已应用"状态。

`activity_lease.py` 与 `session_activity_lease` 表**本 PR 保留**。虽然模块在 host/server 已无生产调用方，但 `tests/test_server_socketio_handlers.py`、`test_server_sessions_routes.py`、`test_agent_board_task_runs.py` 仍用它构造"超限时 409 + 不消费提问"的断言，而这一产品行为在 runner 侧依然需要覆盖。删除它会把该覆盖一并丢掉，属于超出本 PR 范围的清理，且删表是不可逆数据操作。

## 后续修正（同阶段，PR review）

- **未保存配置时的默认值**：初版在两层配置都缺失时返回 `0`，让 runner 退到启动参数；而设置页和 `SessionConcurrencyLimits` 都显示 16，等于管理员不保存一次，展示的配置就不生效。改为返回 `MAX` 语义下的产品默认值 16，`--user-limit` 默认值同步为 16 只作读取失败时的兜底。
- **查询走 Go 网关**：`SessionLimit` 初版沿用被 `NewGateway` 加了 `/api/internal/runner/python` 前缀的 `baseURL`，实际打不到新路由，每次准入都失败并退回启动值。改为像 `ModelChoice` 一样重定向到 `pluginURL`。
- **缓存清理**：写入时顺带删除已过期条目，避免条目数随历史用户总数增长。
- **用户级路径拒绝 `__platform__`**：见上文。

## 顺带的行为修正

设置页保存后的 toast 由"立即生效"改为"对之后开始的会话生效"，因为 runner 侧缓存最多滞后 10 秒。

## 本 PR 不做什么

- 不删除 `session_activity_lease` 表及其迁移。
- 不改 HTTP 请求限流（#2719）。
- 不改用户级配额的前端界面（由下一阶段 `design-admin-ui.md` 承接）。
- 不删 `activity_lease.py` 及其消费它的超限拒绝测试。

## 验收证据

- Go `internal/server`：全局值、用户覆盖优先、用户行缺 key 时回落全局、都缺失返回产品默认值、非法值（0/负数/布尔/浮点/带引号字符串）不产生限额、空 user_id 拒绝、store 报错时返回错误。（后续修正见下文「未保存配置时的默认值」）
- Go `internal/runner/serverapi`：同用户重复查询命中缓存（一次请求）、不同用户各自一条、复制后的 Client 共享缓存、失败不缓存、空 user 不发请求。
- Go `internal/runner/loop`：配置值优先、0/负数回落启动值、无 resolver 用启动值。
- Python：用户覆盖读写、清除回落、用户行只存一个字段、非法值拒绝、非管理员 403、损坏行回落。
- `go vet ./internal/runner/... ./internal/server/... ./cmd/...` 通过；`ba` 全量编译通过。
- `go test ./internal/runner/loop/ ./internal/runner/`、`./internal/runner/serverapi/` 通过；`./internal/server/` 仅 `TestRootPreviewOccupiedPortAndUnauthenticatedAccess` 失败，已在干净 main worktree 复现，为 pre-existing 与本次改动无关。
- Python `test_admin_sandbox_limits`(33)、`test_platform_config_fanout`、`test_sandbox_warmup`、`test_server_socketio_handlers`、`test_server_sessions_routes`、`test_session_activity_lease`、`test_agent_board_task_runs` 全部通过。
- Ruff 通过。
- **未验证**：真实 PostgreSQL 上的并发准入、真实 runner 进程连 Python 的端到端、未重新部署 247/线上环境，未重跑全量回归。

## 下一阶段

用户级配额的管理界面见同目录 [design-admin-ui.md](design-admin-ui.md)。本文件保持为 runner 准入与配置读取链路的记录，不再追加界面内容。
