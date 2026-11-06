# PR-A 本地验证记录（2026-11-04）

S1–S3 证据已填对应 issue；本记录补 S4 与收尾检查。真实 A1–A4 / #4132 I1–I5 待用户部署 78 后执行，本地 fake SDK 不计作端到端通过。

| 范围 | 命令与结果 |
| --- | --- |
| PA 持久化、配置与既有回归 | `pnpm --dir apps/personal-agent test`：423 passed；最后不变值不写入的优化后补跑 `pnpm --dir apps/personal-agent exec tsx --test tests/connector-guides.test.ts`：10 passed |
| PA 生产构建 | `pnpm --dir apps/personal-agent build`：通过；保留现有 chunk size 提示 |
| 来源分组、重新设置、既有管理入口 | `pnpm --dir web/packages/agent-react exec vitest run tests/pa-connector-guides.test.tsx tests/pa-managed-push.test.tsx`：12 passed |
| 新文件 lint | `pnpm --dir web exec biome lint ../apps/personal-agent/server/connector-guides.ts ../apps/personal-agent/web/ConnectorGuideAction.tsx packages/agent-react/tests/pa-connector-guides.test.tsx`：通过 |
| 修改文件整文件 lint | 对 9 个既有 TS/TSX 文件扫描：59 errors / 8 warnings。用 `git show HEAD:<file>` 保存同路径副本，并在同一 biome 配置下对比 category/description 多重集：旧、新均 67 条，新增 0；不清理无关存量 lint |
| Go 说明书与 Context | `cd ba && /opt/homebrew/bin/go test ./internal/host/sessionmcp ./internal/runner/serverapi`：通过 |
| Go 连接器/正式入口 | 按 Makefile 的两个 `go run ./cmd/ba routes --nginx[/-map]` 生成命令同步 nginx 文件；`/opt/homebrew/bin/go test ./internal/server -run 'TestCommittedNginxIncludesMatchRouteAuthority|Test.*Connector' -count=1`：通过 |
| Go server 其余回归 | `/opt/homebrew/bin/go test ./internal/server -skip TestRootPreviewOccupiedPortAndUnauthenticatedAccess`：通过。未排除时该端口用例失败；基线复现见下 |

持久化用例使用真实临时 SQLite：旧 rules 表升级、source 保持、owner 隔离、首次已连接用户仅登记、新连接与 commands/ledger 原子入队、重复轮询、重开数据库、断开保留与配置撤下、显式重新设置、表情 yes/no/skip/未选、设置失败重试和工具幂等回执。可靠投递边界测试还证明读取失败不释放原生等待，后续普通输入仍可投递，未知结果重试保持原 requestId。SDK/runner 在这些测试中是替身，不宣称真实模型或跨机验收。

S4 仅修改 PA SQLite；生产 PostgreSQL 的 S2 迁移、规则 CRUD/隔离/并发验证已用授权的临时 `postgres:16-alpine` 容器完成并停止，见 #4246。S4 未新增 BA 数据库迁移。

## 端口用例基线复现

按用户要求，在 scratchpad 建立指定基线的 detached worktree，只运行这一个测试：

```sh
git worktree add --detach /private/tmp/claude-501/-Users-4paradigm-github-blade-agent/9b89e1c6-f7c8-4bc9-a7db-fe9728e47b27/scratchpad/pr-a-port-baseline 278be443f
cd /private/tmp/claude-501/-Users-4paradigm-github-blade-agent/9b89e1c6-f7c8-4bc9-a7db-fe9728e47b27/scratchpad/pr-a-port-baseline/ba
/opt/homebrew/bin/go test ./internal/server -run '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$' -count=1
```

**基线同样失败**，exit 1，完整输出：

```text
--- FAIL: TestRootPreviewOccupiedPortAndUnauthenticatedAccess (0.00s)
    session_port_proxy_base_test.go:234: busy port not isolated map[] <nil>
FAIL
FAIL github.com/blade-hq/blade-agent/ba/internal/server 0.764s
FAIL
```

与当前分支单独运行的失败位置、错误文本相同；未判断其环境或代码根因，也未扩大范围修改端口实现。完整原始输出保留在同一 scratchpad 的 `pr-a-port-baseline.log`。确认后已从原工作目录执行 `git worktree remove <上述临时路径>`，移除成功。

S3 预览对齐截图已覆盖 `/private/tmp/pr-a-connector-ui/{dark,light}-{desktop,touch}.png`；来自实际共享组件的开发 fixture，布局与操作证据不替代真实 BA/PA 联调。

## S3 审查修复补充

两个慢读取场景（GET 在保存前开始、保存中开始）与两个浏览器管理入口（目录、会话）在修复前均失败，记录 `/private/tmp/pr-a-s3-fixes-red.log`：4 failed / 19 passed。修复后共享组件/PA 管理回归 37 passed；新增真实聊天授权链接入口回归。读取捕获保存修订，在保存开始与结束递增修订，拒收跨越保存的旧响应；保留现有 effect 清理，不增加状态机。

coverage-scan 再核对：BA `ConnectorsPage` → `AccountConnectors`；共享输入 `ConnectButton` → `ConnectorPanel` → `AccountConnectors`，扩展 sidepanel 的 `ChatPanel` 与嵌入 `<blade-chat>` 的 `ChatView` 共用此链；正文 `ExternalAnchor` 直接进入 `BrowserConnectionDialog`。浏览器弹窗直接挂同一 `AccountConnectorRules`，设备/托管与普通表单也复用该绑定；PA `ConnectorDetails` 的规则区本来就独立于授权类型。没有在各宿主复制规则请求或判定。独立 `/connector-auth` 仍只承担登录，iframe 宿主外层提供规则管理。

`pnpm --dir web/packages/agent-react build`（含嵌入）、`pnpm --dir browser-extension build`、`pnpm --dir web/apps/web build` 均通过；7 个相关组件/测试文件 biome lint 通过。此次不改变实时/历史消息形状、QuestionBridge 或工具协议，规则面板共享 SDK 保存/读取，浏览器授权 origin/source 校验与原关闭通知不变；真实登录和部署仍待 78。

## S4 I2 审查修复补充

修复前先新增真实 SQLite + 实际 `Engine.process` 的未完成 Promise 回归：普通用户输入已入队，SDK guide 保持悬挂时 `sendPrepared` 调用列表为 `[]`，预期应为用户输入，测试失败；最后才释放 Promise 做清理（记录 `/private/tmp/pr-a-s4-async-red.log`）。这与原来的立即 reject 用例不同。

修复将读取作为独立异步准备：主会话创建、配置同步和 process 都不 await 该 Promise；未就绪时只跳过引导命令。在途请求复用同一项，缓存就绪后唤醒现有引擎；引导发送前仍沿既有配置同步安装含引导的 solution。SDK guide 增加 RequestInit/AbortSignal，PA 的 1500ms 超时通过 abort 与 Promise race 同时约束；超时保留 pending，下一次处理可再试；关闭时取消并避免迟到写入。没有增加提问或会话状态机。

修复后 `pnpm --dir apps/personal-agent test`：426 passed，覆盖悬挂期间已发送、普通配置不等待读取、并发只读一次、就绪唤醒、fake timer 超时/重试和关闭取消。`pnpm --dir web/packages/agent-client exec vitest run tests/connectors.test.ts`：12 passed，验证 SDK 传递 signal；PA 与 agent-client 生产构建通过，SDK 两个文件 lint 通过。仍只证明本地投递/持久化和 SDK 边界，不替代 78 上 runner/原生提问的 I1–I5 验收。


## S4 超时退避复审修复

先补真实 `Engine.process` + 临时 SQLite + fake Date/setTimeout 的多 tick 悬挂超时用例。修复前首次超时后再跑四个 tick，读取数为 5，预期为 1，确实失败（`/private/tmp/pr-a-s4-backoff-red.log`）。

修复在既有读取缓存旁按 owner 保存当前 pending_id/revision 的重试记录；失败后 30 秒起翻倍、最多 10 分钟，同 key 的冷却期只跳过引导，不请求、不等待。引导身份/连接观察 revision 变化重新计算；更新用户认证、显式配置重试及“重新设置”清除冷却，仍复用当前在途请求。成功清除失败记录；迟到的旧身份失败不能写入当前记录。不增加持久投递状态机。

`pnpm --dir apps/personal-agent exec tsx --test tests/connector-guides.test.ts tests/configuration.test.ts`：22 passed；多 tick 用例验证整个 30/60/120/240/480/600/600 秒序列及修订变化、手动重设和配置重试。`pnpm --dir apps/personal-agent test`：427 passed；PA 生产构建通过。修改的两个既有服务文件 biome 诊断和 HEAD 均为 6 条，新增 0。真实 78 验收继续待部署，本次不登录或修改该环境。

## 部署发现的 S2 迁移版本遗漏与完整 Go 回归

用户在 78 部署发现：新增迁移 `4a7d0e3f6b91` 后，Go `db.RequiredRevision` 仍是前一版 `e4269a1b2c3d`，导致 BA 启动检查等待迁移并反复重启。用户提交 `fb142e551` 修复该常量并推送。本次遗漏源于前面的局部 Go 验证未覆盖 `internal/db`，不能以此前迁移在 PG 上通过代替整个启动链验证。

已使用 fast-forward pull 确认本地代码为 `fb142e551794d0e8b3a2d90569c57e52eda0a298`。执行：

```sh
cd ba
/opt/homebrew/bin/go test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'
/opt/homebrew/bin/go test ./internal/db -run '^TestRequiredRevisionMatchesAlembicHead$' -v
```

完整命令 exit 0：49 个有测试的包通过，6 个包无测试，没有其他失败；包括 `internal/db`、`internal/server` 及全部 runner 包。仅按要求排除已在 `278be443f` 复现的端口用例；未新增其他排除。原始完整日志 `/private/tmp/pr-a-go-all-fb142e551.log`，其中：

```text
ok  github.com/blade-hq/blade-agent/ba/internal/db 0.991s
ok  github.com/blade-hq/blade-agent/ba/internal/server 33.300s
```

版本守护单独执行也通过：`TestRequiredRevisionMatchesAlembicHead` PASS。此次未配置 `BLADE_AGENT_TEST_PG_URL`，可选 PG 用例按既有逻辑跳过；没有把本次 Go 全包通过写成重新完成 PostgreSQL 实例验证。此前 S2 临时 PG16 的迁移/CRUD 证据仍单独保留。

### 常量与生成物复核

| 同步点 | 当前结果与证据 |
| --- | --- |
| Alembic head ↔ Go 启动版本 | Python `ScriptDirectory.from_config(_alembic_config('sqlite://')).get_current_head()` 与 Go 常量均为 `4a7d0e3f6b91`，守护测试通过；前一 revision 仅保留在历史迁移及升级/降级测试中，不是其他运行常量 |
| 迁移 ↔ Python metadata ↔ Go 表定义 | 在三个独立临时 SQLite 内分别应用 Alembic upgrade、`ConnectorRuleSettingRow.__table__.create`、Go `ConnectorRulesSchema`；逐项比较列名/类型/nullability、复合主键、CHECK，完全一致。命令 `uv run --no-sync python /private/tmp/pr-a-check-rule-schema.py`，输出 `/private/tmp/pr-a-schema-check-fb142.log`。此检查不替代 PG |
| Python 新库和已有库 | `host/db.py` 从 Alembic 动态解析 head；server/host 共用 Base。新库 metadata 已含新表，已有库走迁移；无需额外 Python 版本常量 |
| 镜像内迁移资源 | `cicd/Dockerfile.release` COPY 完整 server 并在最终镜像复制该目录；对应 dockerignore 包含 `!server/**`，迁移目录不在 native-extension 编译的 `server/src` 范围内，无需新增打包白名单。这里只查打包源定义，78 实际新镜像仍待用户部署后验版本 |
| nginx locations/maps | 在 ba 中重新运行 `go run ./cmd/ba routes --nginx`、`--nginx-map` 到临时文件，分别 `cmp` 已提交文件：两者 exit 0；Go 路由一致性测试亦在全包内通过 |
| SDK 生成类型 | `pnpm --dir web/packages/agent-client gen:types:check` exit 0、无 diff；本期连接器 REST 类型/方法在 SDK 资源中直接声明，未新增 Socket.IO 事件形状 |
| PA SQLite | `rules.source` 按 PRAGMA 存在检查升级，`connector_guides` 幂等建表；无独立 schema 版本常量。`pnpm --dir apps/personal-agent exec tsx --test tests/connector-guides.test.ts`：14 passed，含旧表升级、重开持久库和请求恢复边界 |

此次复核未发现其他需要同步而遗漏的常量/生成物。真实验收步骤与证据索引已列入 [acceptance-78.md](acceptance-78.md)，从老用户「重新设置」开始。等待用户通知 BA 镜像部署完成，当前未登录或改动 78。

## 2026-11-05 合并 origin/main 与 #4284 子账号语义核对

使用 merge（不 rebase）合入 `ece4c85de`，包含 #4284、#4280、#4277。`store.ts` 同时保留 `logins.actor` 列升级、`rules.source` 列升级及 `connector_guides` 建表，均在基础 users/logins/rules 建表之后、业务访问之前幂等执行。`public-api.md` 使用 `cd web && node scripts/public-api-report.mjs packages/agent-client` 重新生成，再以 `--check` 校验，不手工拼接。

子账号核对结论：登录 actor 只用于账号管理；连接器/规则路由继续从 cookie 解析当前 BA owner，后台命令、工具与配置继续使用持久 conversation.owner。source 表示规则来源、不是用户身份；规则查询和更新同时按 owner 限制。引导表主键为 owner+name，pending 对应自己的可靠命令；说明书内容、读取请求与退避缓存均含 owner，不在切换时共享。父子账号不会继承对方连接、规则或待引导。切回账号不会取消另一账号的任务，也不会仅因切换而重新触发已完成引导。

新增覆盖：

- 扩展 accounts HTTP 测试，在主账号存在飞书规则/pending 时真实切换 cookie 到子账号：子账号只读自己的规则；尝试改主账号规则返回404；首次断开观察不发引导，后续 connected 产生独立 child-owner 命令/会话；子账号完成不清除主账号 pending；切回主账号保留原规则/pending，已完成子账号反复观察不重触发。
- 真实 SQLite 缺少 actor/source 两列、仅缺 actor、仅缺 source 三条升级路径，分别重复开库两次：旧登录 actor 回退正确，source/原规则按已有信息保留，原 pending 不丢，新父子登录能区分 actor 与 owner。
- 定向 `pnpm exec tsx --test tests/accounts.test.ts tests/connector-guides.test.ts`：18 passed。此为本地 HTTP/SQLite 与受控 BA 响应，不冒充真实 OAuth/runner 子账号整体验收；未更改 78。

已完成的合并后检查：

| 检查 | 结果 |
| --- | --- |
| PA `pnpm test` | 431 passed，0 failed/skip；日志 `/private/tmp/pr-a-merge-pa-test.log` |
| PA `pnpm typecheck`、`pnpm build` | exit0；完整生产 Web/server 构建通过，仅有现有大 chunk 提示；日志 `/private/tmp/pr-a-merge-pa-typecheck.log`、`pr-a-merge-pa-build.log` |
| SDK `pnpm test` | 746 passed，2 skipped，49文件通过/1文件跳过（包现有配置）；日志 `/private/tmp/pr-a-merge-sdk-test.log` |
| SDK `pnpm gen:types:check`、`pnpm typecheck`、公共API `--check` | exit0，生成类型无diff，公共面一致 |
| BA `/opt/homebrew/bin/go test ./internal/db` | exit0，包含 Alembic head/RequiredRevision 守护；日志 `/private/tmp/pr-a-merge-go-db.log` |
| nginx `PATH=/opt/homebrew/bin:$PATH make routes` 后比较索引中的两个生成文件 | exit0，无生成差异；日志 `/private/tmp/pr-a-merge-nginx.log` |
| BA `/opt/homebrew/bin/go test ./... -skip '^TestRootPreviewOccupiedPortAndUnauthenticatedAccess$'` | exit0：49个有测试包通过、6个无测试包；只排除既已复现的端口基线用例，无其他排除。runner/loop=164.286s、internal/server=29.292s。完整日志 `/private/tmp/pr-a-merge-go-all.log` |

等待全包期间额外用 `go test -v ./internal/runner/loop -timeout 60s` 查看进度，该诊断命令触及人为设置的60秒整包总时限；原正式全包命令使用默认时限，随后完整通过并覆盖同一包，没有据此跳过任何用例。诊断日志 `/private/tmp/pr-a-merge-go-loop-diagnostic.log`。本次 Go 未另开 PG 实例，不把可选 PG 用例的跳过算成本轮 PG 验证；本轮没有新增或改动 BA 数据库 schema，沿用此前 S2 PG16 证据。

## 2026-11-05 C3 经主会话确认的提示约定

用户批准后，生产改动仅限main/worker的solution提示、delegate_task/append_task/send_email工具描述、邮件Skill和GitHub说明书；工具handler、inputSchema、禁用列表、QuestionBridge、账本状态、数据库、派发及消息路由均未修改。沿用现有err_msg非空表达阻碍：以“待确认”开头，result给出要做什么/对谁/范围多大/尚未执行；main辨认回执后询问用户，实际同意后向原task追加明确范围，不把准备或本轮返回当作业务完成。已有具体授权不重复问，未回复、拒绝和无关插话不作为许可。

先红后绿：在修改提示前新增 `tests/confirmation-contract.test.ts` 并执行 `pnpm exec tsx --test tests/confirmation-contract.test.ts`，exit1，2项失败：main缺少待确认约定；worker缺少可交回主会话的submit_result示例。原始日志 `/private/tmp/pr-a78/github-beta16/c3-contract-red.log`。修改后同命令exit0、2 passed，日志 `c3-contract-green.log`。

测试边界：直接检查真实solution文件装配和settings（main可原生提问/worker仍禁用），校验主会话与worker共享待确认标记和四项信息、委派工具说明携带真实用户答复/同意范围；另把提示里的submit_result示例通过现有ledger.finish/reconcile写入真实SQLite，确认回执携带原task/command/execution以及所有待确认内容到main，不标为succeeded，随后追加仍是原task。终态事件和session只作为单元边界夹具，未运行模型、BA、OAuth或沙盒，不冒充端到端或C3已通过。

GitHub说明书编号+checksum为608字符，邮件Skill为1144字符，均低于20000。`cd ba && /opt/homebrew/bin/go test ./internal/host/sessionmcp -run 'TestGuide|TestBuiltinGuidesAreBoundedAndSelfContained'` exit0，guide校验通过。当前未改78；等集成镜像部署后，以自然业务目标实测回传→main询问→同意后原task执行，并核对request/execution/question身份、插话和历史。本地契约测试不能替代该验收。

最终本地验证：`cd apps/personal-agent && pnpm test` 433 passed / 0 failed / 0 skipped（日志 `/private/tmp/pr-a-c3-pa-tests.log`）；`pnpm typecheck`、`pnpm build` 均exit0（`/private/tmp/pr-a-c3-pa-typecheck.log`、`pr-a-c3-pa-build.log`）。TypeScript AST对比将tools.ts的description文本归一化后与修改前完全一致，确认没有handler/schema变化。未改SDK、Go执行路径或数据库，未将局部测试扩称为真实C3验收。

## 2026-11-06：真实 PostgreSQL 与旧用户引导补验

本轮以 `8dac6314f` 为代码基线，使用当前分支；没有访问或修改78。原始命令脚本、日志、截图统一在 `/private/tmp/pr-a-validation-20261106/`，筛选后的结构化记录为 [evidence/pg-old-users-20261106.json](evidence/pg-old-users-20261106.json)。发现并修复一项真实入口遗漏；未修改迁移、存储或引导状态逻辑。

### 数据库结果与命令

CI `.github/workflows/ci.yml` 使用 `postgres:16-alpine`，本轮相同。`docker run -d --rm --name pa-a-pg -e POSTGRES_PASSWORD=pg -p 127.0.0.1:0:5432 postgres:16-alpine` 后，`docker port pa-a-pg 5432` 返回 `127.0.0.1:55005`。

- 在 `server/` 执行 `BLADE_AGENT_DATABASE_URL=postgresql+psycopg://postgres:pg@127.0.0.1:55005/postgres uv run --no-sync alembic upgrade head`，exit0。实查 head=`4a7d0e3f6b91`，表包含五列、四列联合主键、allow/ask/off CHECK。日志 `alembic-upgrade-head.log`、`pg-schema.log`。
- 根目录执行 `BLADE_AGENT_TEST_PG_URL=postgresql+psycopg://postgres:pg@127.0.0.1:55005/postgres uv run --no-sync pytest --run-e2e -n 0 server/tests/test_connector_rules_migration.py -v --timeout=60`，1 passed。覆盖从旧head升级、覆盖值保留、非法值拒绝、降级后重建和空库bootstrap。必须有 `--run-e2e`，否则默认跳过，不算通过。日志 `pg-migration-test.log`。
- 在 `ba/` 执行 `BLADE_AGENT_TEST_PG_URL=postgresql://postgres:pg@127.0.0.1:55005/postgres /opt/homebrew/bin/go test ./internal/host/sessionmcp -run '^TestRuleStorePostgres$' -v -count=1`，exit0。实际Go领域规则读写、并发局部更新、用户隔离、恢复默认删除覆盖及过滤验证均在PG执行。`/opt/homebrew/bin/go test ./internal/db -count=1 -v` 也通过，含RequiredRevision守护。日志 `pg-go-rules.log`、`go-db.log`。
- 根目录执行 `uv run --no-sync python /private/tmp/pr-a-validation-20261106/pg-workers.py`：空库、旧head各启动5个独立Python进程，通过实际 `get_engine -> _run_alembic_upgrade` 路径并发初始化、读写各自规则；10/10进程exit0，每个返回实际PID/head/value，空库耗时1.271–1.583秒，旧库0.255–0.507秒。`lock_timeout=15s`、`statement_timeout=30s`，父进程有60秒超时。未出现死锁，5条覆盖分别保留；每组结束清理测试schema。日志 `pg-workers.log`、`pg-worker-{fresh,upgrade}-{0..4}.log`、`pg-workers-result.json`。这是**数据库初始化多worker验证**，不是完整ASGI/沙盒全服务启动。容器日志中的CHECK错误来自故意插入非法值的测试，不是死锁。

PA `rules.source` 由 `node:sqlite` 的本地Store负责，并不存在PA PostgreSQL后端。本轮用真实SQLite验证：创建旧表并移除source列，关闭PA进程，再创建完整本地PA HTTP服务读取同一数据目录；真实构造迁移恢复source列，旧规则source=null、正文不变。通过正常PA API新增source=connector.builtin.feishu规则、修改时省略source仍保留、另一owner修改被拒绝；第二次重启后仍存在。`pa-server.mts`、`pa-check.mts` 为实际运行脚本，`pa-api-result.json`、`pa-api.log`、`pa-final-db.json` 为证据。不能将这部分描述为PA的PG验证。

### 已连接旧用户与两个主动入口

使用本机新造的两个旧账号，BA连接状态夹具始终为飞书connected，PA真实存储最初没有任何connector_guides或commands。PA进程重启后正常读连接器目录：只写available=1的已见记录，pending_id=null，commands=0、messages=0；再次关闭并重新启动独立PA进程后仍无自动引导。规则页和连接器详情页点击“重新设置”，各自生成唯一pending_id=command_id及同owner的activity_runs行，未跨用户。截图 `legacy-{before,after}-restart-action.png`、`other-{before,after}-restart-action.png`；`pa-browser-result.json` 记录两组身份。

补查没有任何飞书来源规则的旧用户时发现真实缺陷：规则页按已有规则source渲染分组，所以没有飞书组，也没有“重新设置”，详情页则有入口。先执行生产浏览器 `CASE=red pnpm exec tsx /private/tmp/pr-a-validation-20261106/pa-rules-empty.mts`（在apps/personal-agent下），因找不到按钮失败，保存 `rules-no-source-red.log`、`rules-no-source-red.png`。修复RulesPane复用连接器目录查询：飞书已连接且可用时，即使没有同源规则也保留飞书分组和既有重新设置组件；未连接不增加空入口。读取目录仍仅登记旧用户，不发起引导。

重新生产构建后，同脚本 `CASE=green` 通过：正常PA HTTP创建pending `d0c05185-cc3f-4f6a-8ae1-99bd15674522`，唯一instruction command同id、owner=legacy；只有点击后才出现。截图 `rules-no-source-green.png`、`rules-no-source-green-after.png`，记录 `rules-no-source-result.json`。新增共享UI回归覆盖“无规则”“仅有普通规则”“未连接”三种状态，合计4项（含原来源分组/重试用例）通过；相关两个PA共享UI文件15/15通过。原始日志 `rules-entry-unit-green.log`、`react-pa-tests-fixed.log`。

修复后 `cd apps/personal-agent && pnpm test`：433 passed，0 failed/skip（`pa-tests-fixed.log`）；`pnpm build` 含typecheck及生产构建通过（`pa-build-fixed.log`）。本轮不改变SDK/BA会话协议或QuestionBridge。PA独立数据/引导17条测试另行通过（`pa-guide-tests.log`）。

边界：浏览器穿过真实PA HTTP/router/SQLite及生产构建；连接器服务为本地已连接夹具，engine派发被暂停以核对“是否产生引导输入”，没有模型/runner/原生卡片、飞书扫码、外部消息、实时/历史执行结果的E2E验收。I1–I5的运行机制未改，本轮仅验证入口和持久触发身份，不将pending/HTTP成功作为实际执行完成。

清理：已执行 `docker stop pa-a-pg`，`--rm`移除容器；本轮本地PA进程已停止，造出的SQLite、key、文件及登录cookie已删除。仅保留筛选记录、脚本、日志与截图。`cleanup.json`有检查结果；没有操作其他容器、全局安装或线上数据。
