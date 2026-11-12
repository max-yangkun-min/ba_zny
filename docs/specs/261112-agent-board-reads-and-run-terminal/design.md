# Agent Board 读接口进 Go 与 run 结案事实落库

关联 #2201。本记录覆盖 [run-terminal-facts](../261112-run-terminal-facts/design.md) 的
第 1 片（只落事实、不改结算裁决），并记录 Agent Board 读接口的迁移边界。

## 1. 范围

三块改动，各自独立可回滚：

| 改动 | 类型 | 是否改变对外行为 |
| --- | --- | --- |
| Agent Board 六条读路由由 Go 应答 | HTTP 路由归属 | 否（响应逐字节等价） |
| `session_run_terminals` 落库 | 数据库 schema（Go 自己建表） | 否（新增表） |
| 结算等待优先读该表 | Python 结算的发现路径 | 否（文件轮询保留为兜底） |

## 2. Agent Board 读接口

### 2.1 为什么是这六条

`server/routes/agent_board*.py` 共 60 条路由，本片只切 6 条：

- `GET /api/agent-board/projects`
- `GET /api/agent-board/projects/{project_id}`
- `GET /api/agent-board/projects/{project_id}/members`
- `GET /api/agent-board/projects/favorites`
- `PUT|DELETE /api/agent-board/projects/{project_id}/favorite`
- `GET /api/agent-board/drafts`

判据是**依赖面**：这六条只读数据库，不碰 git、不创建会话、不触发 run。其余 54 条各自
依赖 `ensure_user_home`、`_run_git`、会话创建或结算机制，见后续分片。

### 2.2 必须逐字节对齐的地方

以下每一条都是「做错了不报错，只会安静地给出不同结果」：

- **`owner_username` / `owner_display_name` 始终存在**，用户行缺失时是 `null`。Python 是
  `asdict()` 之后再赋值 `None`，键不会被删。
- **草稿空标题是「未命名」**，取自 `_agent_board_bootstrap.UNNAMED_TITLE`；不是
  「未命名任务」。
- **收藏是成员行上的偏好**：非成员 `PUT` 返回 404 且不建行。`is_favorite` 从
  `agent_board_project_member` 取，不是项目表。
- **成员 `username` 在用户行缺失时回退 `user_id`**（`_member_view`）。
- **drafts 的 Solution 过滤比对 `solution_identity_json` 的存储形式**，即
  `json.dumps(..., sort_keys=True, separators=(",", ":"))` 的产物；不重建对象再序列化。
- **drafts 要排除定时任务会话**：Python 的 `SessionIndex.list()` 默认
  `include_scheduled=False`，会加 `NOT EXISTS (scheduled_task_sessions)`。漏掉它会让
  app-dev 的定时执行以草稿身份出现，甚至被绑成普通草稿。
- **`check-path` 不能被 `{project_id}` 通配吞掉**：它是同前缀下的另一条 Python 路由，
  导入对话框用它判断文件夹是否存在。用 `excludedValues` 排除，nginx 正则同步生成
  `(?!check-path/?$)`。

### 2.3 Python 侧暂不删除

按 #2201 的规则，切流 PR 应同时删除 Python handler。本片**不删**，理由：

实测 `create_app()` 在测试环境下 `/api/agent-board/*` 整体返回 404（未改动的
`pending-members` 同样 404），也就是说那批 Python 测试从未覆盖这条路径。在这个前提下
删 handler 只是删掉一个可以对照的参照物，并不能证明任何事。等生产观察一版、且 Python
app 的路由挂载问题查清后再删。

## 3. run 结案事实

### 3.1 问题

Go 把 `run_end` 写进 `session.jsonl`，但「这次 run 结束了」这个结论只存在于文件里。
Python 的结算方要发现它只能每秒读一次文件尾部，于是「谁还在等」必须钉在某个进程里，
重启后只能把未结算的全标成 `interrupted` 并规定永不允许成功。

### 3.2 表与写入

```sql
session_run_terminals(session_id, run_id, status, finish_reason, log_seq, terminated_at)
PRIMARY KEY (session_id, run_id)
```

由 event consumer 在**消费 `run_end` 的同一事务**里写入：

- 顺序保证：行不可能指向一个没有落地的 `run_end`。
- 幂等：主键 + `ON CONFLICT DO NOTHING`。重复消费、重启、重复投递都不产生第二行，
  也不会改写第一个结论——终态是事实，不是状态。
- 词表校验：`status` 不在 `run_end` 词表内就**拒绝写入**并报错，而不是存一个自己不认识
  的值让每个读者去猜。压缩控制记录不写（它不改变会话是否在跑）。

表由 Go 的 `consumer.EnsureSchema` 创建，因此已登记进 `host/db.py` 的 `_GO_TABLES`，
否则启动时的 schema 比对会把它当作意外表报 drift，Alembic 自动生成也可能提议删除它。

### 3.3 没有加认领列

`EnsureSchema` **不加任何列**。曾经试过给 `session_run_waiters` 加
`claimed_by` / `claimed_at` / `lease_until` 为下一片做准备，后来撤掉了：没有任何代码
读写它们，而启动期 ALTER 会在生产 PostgreSQL 上因锁或权限变成一次 readiness 失败。

下一片的方向是去掉认领这个概念本身——用业务状态的条件更新去重，见
[settlement-without-claim](../261112-settlement-without-claim/design.md)。那里也不需要
这些列。

### 3.4 结算发现路径

`OwnedRunSettlements._terminal()` 改为先查 `session_run_terminals`，文件轮询降为兜底。
两种回落是必要的：早于这张表的 run，以及 consumer 尚未消费到的 run。查询失败（例如库里
没有这张表）同样按「还没结束」处理。

## 4. 本片没有做什么

**没有改结算裁决。** 去重仍然依赖 `OwnedRunSettlements.tasks` 这个进程内字典和
`session_run_waiters` 的三态；`settle_owned_run()` 在 5 秒超时后返回 `False` 时，后台
协程仍在重试。因此：

- 看板任务的 start / stop 仍然不能在 Go 侧安全结算；
- 多实例仍然不成立。

下一片的方向（用业务状态自身的条件更新去重，去掉认领与租约）见
[settlement-without-claim](../261112-settlement-without-claim/design.md)。

## 5. 验收

| 用例 | 期望 | 证据 |
| --- | --- | --- |
| 项目列表、详情、成员 | 响应与 Python 逐字节一致；非成员 404 | `go test ./ba/internal/server -run AgentBoard` |
| 收藏 | 用户隔离；非成员 PUT 404 且不建行 | 同上 |
| drafts | 排除已绑定、headless、定时任务、其他 Solution | 同上 |
| `check-path` | 不被 `{project_id}` 认领，归 Python | `route_ownership.json` 样本 + 真实 nginx 模板解析 |
| 终态写入 | 每个 run_end 恰好一行；四次状态原样往返；三次重复消费仍一行 | `go test ./internal/runner/consumer` |
| 缺失终态 | 未结束的 run 返回 nil，不是错误 | 同上 |
| 结算发现 | 有记录终态时不再轮询文件 | `tests/test_owned_run_settlements.py`、`test_runner_lifecycle.py` |
| 历史不变 | `session.jsonl` 内容与改动前逐字节一致 | 差分（读写路径未改） |

已知失败且与本片无关：`TestRootPreviewOccupiedPortAndUnauthenticatedAccess`、
`TestS1ManualCompactionHasOneSanitizedTerminalNotification`、
`TestRenderHtmlEngineSurvivesPlatformOutage`，均为改动前就失败。
