# PocketBase v0.39.7 技术 Spike 报告

> 对应 `tasks.md` 任务 2（决策门）。用一次性脚本 + `curl` + `pocketbase` 原生 CLI，针对隔离实例（127.0.0.1:8091，独立 `pb_data`/`pb_migrations`，一次性随机口令）实测，验证被降级为「待验证」的关键假设。**未写任何产品代码。** 证据脚本/输出见本目录 `scripts/`、`out/`、`proxy/`、`instance/pb_migrations/`。

## 结论速览

| Spike 项 | 结论 | 对设计的影响 |
|---------|------|-------------|
| a 迁移/automigrate | ✅ 管理 REST 变更**会**生成迁移；空卷 `migrate up` 可完整恢复 | 迁移优先候选 1（原生 automigrate）**可行**；但文件名非确定、down 不保数据 |
| b 在线官方备份 | ✅ 仅运行中可备份；**默认落在 `pb_data/backups/` 卷内**；含 DB+WAL+上传文件；恢复=在线 API、进程内重启同 PID ~2s | **证实**发布协议必须「在线备份→复制卷外」；制品排除需含 `pb_data/backups` |
| c 代理默认拒绝 | ✅ allowlist 代理**拦掉全部管理 API**（403），业务 API 放行 | P0-2 反向代理架构**成立**，路由矩阵见 §c |
| d 权限越权矩阵 | ✅ 安全守住，但**状态码语义与原假设不同**；manageRule ≠ 建号 | **修正**设计 §7：list 是过滤非拦截、create 失败 400、成员建号靠 createRule |
| e 管理员引导 + token | ✅ CLI 在运行实例 dir 建 superuser 即时生效；删除后其 token 立即 401 失效 | P0-3/P1-4 临时 superuser 引导**可行**，撤销即失效、无需额外吊销 |
| f 双进程 + realtime | ⚠️ realtime 经代理可建连；supervisor/SIGTERM 需容器内验证 | 代理不阻断 realtime；监管细节留容器集成阶段 |

---

## a. 迁移机制 / automigrate（P0-4 决策门）

**做法**：隔离实例 `--automigrate`（默认开），经 `POST /api/collections` 建 `expenses` 表、`PATCH` 增删字段，观察 `pb_migrations/`。

**证据**：
- 建表 → 生成 `1784466782_created_expenses.js`；改字段 → `1784466806_updated_expenses.js`。**管理 REST 变更确实触发 automigrate**（这是 review 反复质疑的点，实测为真）。
- 生成文件**含 up + down**：`created` 的 down = `app.delete(collection)`；`updated`（删 amount + 增 note）的 down = 重新 addAt(amount) + remove(note)。
- **空卷恢复**：全新 `pb_data_fresh` + 仅 `pb_migrations`，`pocketbase migrate up` → `Applied 1784466782_...` `Applied 1784466806_...`，结构完整重建。

**关键限制（证实 review 担忧，不预设）**：
- **文件名带时间戳**（`1784466782_...`），跨环境/重生成**不确定**。→ 对策：把 automigrate **生成的文件作为唯一可信来源提交**，不依赖重生成的确定性。
- **down 迁移只恢复结构、不恢复数据**：删字段的 down 只重新 addAt 空字段，原列数据已丢。→ 破坏性迁移必须走审批 + 发布前备份（设计已含）。
- **automigrate 无 rename 语义**：字段改名在 API 层表现为「删旧列 + 增新列」= 数据丢。→ 若要保数据的改名，需在迁移工具层显式处理（拟自研 `renameFrom` 仍需另设计，不是原生）。
- 字段/表默认规则全为 `null`（= 锁定/仅超管），见 §d。

**候选裁决**：候选 1（原生 automigrate 产出迁移 + 提交为源）**可行且最省事**，采纳为主路径；候选 2（JS 迁移模板生成器）仅在需要保数据的破坏性变更（改名/改类型）时作为补充。候选 3（reconciler）不需要。

## b. 在线官方备份与有状态发布（P0-1）

**做法**：运行中实例 `POST /api/backups`；上传文件后再备份；删记录后 `POST /api/backups/{key}/restore`。

**证据**：
- 备份**需运行中实例**，`POST /api/backups` → HTTP 204。
- **备份默认落在 `pb_data/backups/` —— 卷内**（`instance/pb_data/backups/release_r1.zip`）。→ **证实**发布协议必须「在线备份后复制到卷外回滚区」，且**制品排除规则须新增 `pb_data/backups`**。
- 备份**内容完整**：`data.db` + `data.db-wal/-shm` + `auxiliary.db(+wal/shm)` + `storage/<col>/<rec>/<file>`（上传文件）+ `types.d.ts`。含 WAL 与上传文件，是一致快照。
- **恢复**：`POST /api/backups/{key}/restore` → 204，**进程内重启**（同 PID 3411071，~2s 恢复健康），记录数 1→2 复原。恢复也需运行实例。

**对协议的确认**：v3 修正的顺序（维护阻写 → 排空 → **运行中在线备份** → 复制卷外+校验 → 停旧 → 迁移 → 启新；失败从卷外恢复）与实测一致。「停机后调在线备份」确不可行。

## c. 代理默认拒绝 allowlist + 路由矩阵（P0-2）

**做法**：`proxy/allowlist_proxy.py`（默认拒绝，按 collection+method allowlist）监听外部 8099 → 上游 8091；每个端点分别经代理和直连探测。

**路由矩阵**（`proxy=` 经外部代理，`direct=` 直连上游证明端点真实存在）：

| 端点 | method | 经代理 | 直连 | 结论 |
|------|--------|:---:|:---:|------|
| `/_/`(admin UI) | GET | **403** | 200 | 拦截 ✅ |
| `/api/collections`(列 schema) | GET | **403** | 200 | 拦截 ✅ |
| `/api/collections`(建表) | POST | **403** | 400 | 拦截 ✅ |
| `/api/collections/notes`(表 schema) | GET | **403** | 200 | 拦截 ✅ |
| `/api/backups` | GET/POST | **403** | 200/204 | 拦截 ✅ |
| `/api/settings` | GET | **403** | 200 | 拦截 ✅ |
| `/api/logs` | GET | **403** | 200 | 拦截 ✅ |
| `/api/crons` | GET | **403** | 200 | 拦截 ✅ |
| `/api/collections/_superusers/records` | GET | **403** | 200 | 拦截 ✅ |
| `/api/collections/_superusers/auth-with-password` | POST | **403** | 400 | 超管登录拦截 ✅ |
| `/api/health` | GET | **200** | 200 | 放行 ✅ |
| `/api/collections/notes/records` | GET | **200** | 200 | 业务放行 ✅ |
| `/api/collections/appusers/auth-with-password` | POST | 400(=直连) | 400 | 业务登录放行 ✅ |
| `/api/realtime` | GET | 建连(SSE) | 建连 | realtime 放行 ✅ |

**结论**：默认拒绝 + 按声明 collection/method 的 allowlist **可把全部管理 API 隔离**，包括超管登录本身，同时业务 CRUD/auth/realtime/health 正常。P0-2 架构成立。代理配置示例见 `proxy/allowlist_proxy.py`（生产用 Caddy/nginx 等价规则）。

## d. 权限越权矩阵 + manageRule + null/"" 语义（P0-5/P1-1/P1-3）

**做法**：`scripts/perm_matrix.sh` 建 auth 表 `appusers`（含 `is_app_admin`）+ 业务表 `notes`（owner 关联 + 候选五类 rule），用真实 HTTP 跑越权矩阵。输出 `out/perm_matrix.out`。

**候选 rule 表达式（实测有效，安全守住）**：
```
notes.listRule / viewRule : @request.auth.id != "" && owner = @request.auth.id
notes.createRule          : @request.auth.id != "" && @request.body.owner = @request.auth.id
notes.updateRule          : owner = @request.auth.id && @request.body.owner = @request.auth.id
notes.deleteRule          : owner = @request.auth.id
```

**关键语义修正（与设计原假设不同——这是本项最大价值）**：
1. **非空 list/view rule 是「过滤」不是「拦截」**：匿名/他人访问列表 → `200 + totalItems:0`（空集），**不是 403**。→ 审计与测试必须断言「返回 0 条」而非「403」。
2. **只有 `null`(锁定) rule 才对读返回 403**：`listRule=null` 时匿名和普通登录用户均 403。
3. **create rule 违规 → `400`**（"Failed to create record."），不是 403。伪造 `owner=B`、匿名建记录都被拒（400）。
4. **view/update/delete 命中不到（被 rule 过滤）→ `404`**。B 读/改/删 A 的记录均 404；A 把自己记录 owner 改成 B 被拒。
5. **`@request.body.owner` 访问器有效**：可约束创建/更新时 owner 必须等于当前用户，防伪造/篡改。
6. **`""`(空串) rule = 公开**：`createRule=""` 允许匿名 create（200），用于公开提交表单。

**manageRule ≠ 建号权限（重要设计修正）**：
- `manageRule` 允许时，应用管理员**建新成员账号仍失败（403）**——因为 CREATE 受 **createRule** 管，不受 manageRule。
- 把 `appusers.createRule` 改为 `@request.auth.is_app_admin = true` 后，应用管理员建成员**成功（200）**，普通用户建号**失败（400）**。
- → **结论**：让应用管理员建成员账号要靠 **createRule 限定到 admin**；`manageRule` 管的是「对已存在账号的特权操作」（免旧密码改密、改 verified 等）。设计 §5.1/§7 需据此改。

## e. 管理员引导 + token 失效（P0-3/P1-4）

**证据**：
- CLI `pocketbase superuser create --dir <运行实例的dir>` → 运行中实例**立即识别**新超管（`auth-with-password` 成功）。验证「内部通道（docker exec CLI）临时创建 superuser → loopback 建首个应用管理员」可行。
- CLI `superuser delete` → 该超管**已签发 token 立即 401 失效**（before=200，after=401）。→ P1-4「即创即销」安全，撤销后 token 自动失效，无需额外吊销机制。
- **并发注意**：CLI 在运行实例 dir 上做账号写入 = 与运行进程并发访问同一 SQLite。账号级小写入实测无碍，但**迁移等重写入不可如此并发**（仍须走 §2 停旧后迁移）。

**附带发现**：PocketBase **拒绝无 TLD 的邮箱**（`x@local` → "missing or invalid email address"）。→ 应用管理员/成员邮箱需合法域名；脚手架与文案注意。

## f. 双进程监管 + realtime 经代理（P1-1）

- realtime（`/api/realtime` SSE）经 allowlist 代理**可建连**（长连接保持），代理不阻断。
- supervisor/SIGTERM 转发/「PB ready 后代理才接流量」/「任一进程死则容器失败」属**容器运行时**行为，本机脚本 spike 未起容器，留到容器集成阶段验证（tasks 4）；本报告已确认代理与 PB 分离、realtime 可穿透，架构无阻碍。

---

## 需要写回设计的修正清单

1. **§7 权限**：越权判定按实测语义——list/view 非空 rule 返回**空集**（断言 0 条，非 403）；create 违规 = **400**；view/update/delete 不命中 = **404**；`null`=锁定、`""`=公开。
2. **§5.1/§7 账号**：应用管理员**建成员账号靠 createRule 限定 admin**，非 manageRule；manageRule 仅用于已存在账号的特权操作，单独纳入审计。
3. **§2/§6 制品排除**：新增排除 `pb_data/backups/`（在线备份默认落在卷内）。
4. **§2.2/§8.1 备份**：确认「在线备份 → 复制卷外」为必需（备份默认在卷内）；恢复为在线 API、进程内重启。
5. **§3 迁移**：原生 automigrate 覆盖 REST 变更、可空卷重放 → 定为主路径；但**提交生成文件为源**（文件名非确定）、**down 不保数据**、**无原生 rename**（保数据改名需迁移工具层显式处理）。
6. **邮箱**：合法域名约束写入 skill/脚手架。

> 决策门结论：上述修正写回设计后，迁移/发布/代理/权限/账号五条边界均已有 v0.39.7 实证，可进入产品实现（`blade db` 与发布系统）。
