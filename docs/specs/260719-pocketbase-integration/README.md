# 软件工厂集成 PocketBase 后端能力

> 本文是本特性的**唯一权威文档**，整合了需求、技术设计、实施计划与 v0.39.7 技术 spike 结论。评审历史见附录 A。
> 相关证据脚本见 `spike/`。

## 1. 简介

软件工厂（app-dev solution / Factory V3）生成的应用以纯前端为主，缺少「能登录、能存数据、能上传文件、能多端实时同步」的后端。[PocketBase](https://pocketbase.io) 是一个 Go 写的**单文件后端 BaaS**（内嵌 SQLite + 账号鉴权 + 文件存储 + 实时订阅 + admin 后台，约 20MB 空转，可直接托管前端静态资源）。本特性让生成的应用能开箱即用地配一个 PocketBase 后端。

目标用户是财务/法务/市场等非技术人员，生成的多为低并发内部小工具。

## 2. 范围（MVP / 后续）

**MVP**
1. 应用独立账号 + 应用管理员手工建号
2. 初始管理员安全领取链路
3. 结构随迁移可重放、运行数据在卷（`pb_data` 不进制品）
4. 单实例有状态安全发布 + 迁移失败恢复
5. 稳定 `app_id`（服务端权威，复用 Factory V3 项目 ID）
6. 基础权限门禁（默认拒绝 + 五类 rule 缺失即失败 + secret 扫描）
7. 数据卷持久化 + 手动一致性备份
8. admin UI 网络隔离（发布容器反向代理）
9. 前端本地资源 + 基础 CSP

**后续（明确非首期，可拆独立 spec）**
邀请码全生命周期、公开注册/邮箱验证（本地 SMTP）、应用转让、组织共享、自助数据导出、自动备份恢复演练、宽限期删除完整状态机、配额/全面限流、平台级加密秘密管理、卷快照零停机发布。

**非目标（首期）**：Blade SSO / 应用继承平台身份、跨应用统一账号、高并发调优。

## 3. 核心决策

- **每应用一套 PocketBase**（而非全局共享）：物理隔离数据/用户/故障/性能/备份，复用现有「每应用一容器」部署模型。共享单库只在「同组织故意共享用户与数据」时才划算，不符合工厂「每项目独立」的模型。对比见附录 C。
- **agent-native**：PocketBase 作为**沙盒平台能力**（二进制烘焙进镜像、恒定可用），用法靠 **skill + 提示词**引导智能体自主使用；只有跨租户隔离、鉴权密钥、不可逆数据损坏等平台不变量才上强制隔离，不为「防智能体犯错」堆后端网关。
- **首期应用独立账号**（非 SSO）：每应用独立用户池，Blade 身份不映射到应用身份。SSO 是明确非目标（做 SSO 需改前端认证流与身份声明，不是换后端地址就行）。

## 4. 需求（验收标准）

以 EARS 表述，编号 R1–R12。

- **R1 后端基础能力**：应用声明需要后端时提供独占 PocketBase 实例（数据表/账号/文件/实时）；断网下构建/发布/登录/CRUD/上传/实时均可用。
- **R2 应用独立账号**：每应用独立用户池，账号与登录态互不可见；Blade 用户与应用用户无自动映射；支持应用管理员/普通成员/匿名提交者三种角色。
- **R3 初始管理员领取与找回**：首次发布生成一次性、短期、绑 `app_id + Blade owner` 的领取凭证；在已登录 Blade 的受控入口领取；设密后凭证立即失效（防重放）；管理员可为成员建号/重置；默认不开放公开注册。
- **R4 数据所有权**：所有权绑稳定 `app_id`，归 Blade 项目所有者；复制应用生成新 `app_id` 且不复制生产数据；记录带 owner，成员默认只读写自己的。
- **R5 数据生命周期与有状态发布**：制品仅含前端+`pb_migrations`+`pb_hooks`，不含 `pb_data`；空卷仅凭制品可恢复完整结构；开发目录的测试数据/凭据不得进制品；**发布不得让两个 PocketBase 同挂一卷**，采用维护窗口内「阻写→排空→在线备份→复制卷外校验→停旧→迁移→启新，失败从卷外恢复」；每次发布必创建自动回滚点；RPO=0 需「阻断新写+排空+备份校验成功」三条成立。
- **R6 应用身份稳定**：`app_id` 服务端权威、不可由工作区文件声明；重命名/跨会话/重发保持不变并挂同一卷；拒绝伪造 manifest 挂他人卷。
- **R7 下线/删除/恢复**：下线保留数据可恢复；删除经显式确认后回收卷；失败不显示成功。
- **R8 备份**：运行中一致备份（不裸拷卷）；区分「发布自动回滚点（强制）/用户手动灾备/结构导出」；MVP 手动灾备。
- **R9 默认安全门禁**：静态门禁只负责可确定判断的平台不变量，包括规则缺失、PocketBase 明确公开标记、canonical 全登录用户宽权限、账号表公开注册、过宽 `manageRule` 与未保护文件；任意自定义 rule 的 owner/组织/角色语义不由 CLI 猜测。智能体必须根据实际 collection、角色和允许动作生成并运行匿名、用户 A、用户 B、管理员权限矩阵，覆盖跨用户读写、owner 伪造/转移和权限提升；权限模板与矩阵状态码经 v0.39.7 实测。
- **R10 admin 隔离与攻击面**：`/_/` 对最终用户不可达；前端本地资源+基础 CSP；正确处理响应头/HTTPS/WSS/代理头；基础上限（体量/连接/SQLite timeout）。
- **R11 离线合规**：二进制与前端 SDK 版本锁定、离线可用；不引 CDN；构建期受控下载可覆盖为内网镜像。
- **R12 多项目并发**：开发实例身份按项目解析、不依赖固定端口/全局地址；停/查不误伤其他项目；后台进程纳入统一管理。

## 5. 技术设计

### 5.1 架构

每应用一个 PocketBase（单进程托管 `pb_public` 前端 + API + realtime，运行数据在独立卷）。发布容器内置**本地反向代理**持有对外端口，PocketBase 只监听 loopback。

```
生成应用目录/
├── pb_public/       前端构建产物（PocketBase 托管，和 API 同源同端口）
├── pb_migrations/   表结构迁移（随代码走，发布靠它重建结构）
├── pb_hooks/        可选：JS 扩展
└── pb_data/         运行数据（sqlite + 上传文件 + 账号）→ named volume，不进制品
```

原则：代码定义结构、卷保存状态；开发与发布走相同迁移；应用身份独立于会话；默认安全失败；平台承担数据库生命周期。

### 5.2 三类数据边界

| 内容 | 载体 | 进制品 |
|------|------|:---:|
| 表结构/规则/索引 | `pb_migrations/` | ✅ |
| 系统初始数据（无真实个人数据） | 幂等迁移/bootstrap | ✅ |
| 开发样例数据 | `fixtures/` + 手动 seed | ❌ |
| 线上记录/上传文件/账号/密钥 | `pb_data` 卷（含 `pb_data/backups/`） | ❌ |

发布强制排除 `pb_data/**`、`*.db*`、凭据文件，并做 secret 扫描（命中即拒绝发布）。

### 5.3 迁移（唯一结构来源）

开发实例以 `--automigrate` 启动，通过管理 REST / admin 后台建改表时，PocketBase **自动生成含 up/down 的迁移文件**到 `pb_migrations/`（spike 已验证覆盖 REST 变更）。这些迁移文件是**唯一可信来源**，提交进代码；发布只重放未执行迁移；空卷 `pocketbase migrate up` 即可重建完整结构。

限制（spike 实证）：迁移文件名带时间戳（**须提交产物为源**，不依赖重生成确定性）；down 迁移只恢复结构不恢复数据；无原生 rename（改名=删+增=丢数据）→ 保数据的破坏性变更需在迁移工具层显式表达 + 发布前备份 + 审批。

### 5.4 有状态发布协议

官方备份/恢复 API 均需运行中实例，故不能复用无状态蓝绿。MVP 采用维护窗口方案（禁止两个 PocketBase 同挂一卷）：

1. 代理进入维护模式，拒绝最终用户流量（尤其写）
2. 排空活跃请求
3. **运行中**经内部通道临时 superuser 调官方 API 做一致性备份
4. 备份复制到 `pb_data` **卷外**、按 `app_id + release_id` 管理并校验（= 自动回滚点）
5. 停旧实例，确认锁释放
6. 同卷迁移 + 启新 + 健康冒烟
7. 失败：从卷外归档恢复 `pb_data` + 启旧
8. 撤销临时 superuser、清理临时归档、退出维护

SLO：短暂停机；RTO=恢复卷外归档+启旧；RPO=0（前提：阻断新写+排空+备份校验成功）。

### 5.5 应用身份与生命周期

`app_id` 权威来源 = **服务端项目记录**（首选复用 Factory V3 项目 ID，路由 `/projects/p/<proj_id>/`，即 `agent_board_project.id`；待确认唯一性/归属满足）。卷/备份/权限绑 `app_id`；CLI 发布只提交项目上下文；复制/转让走平台 API；挂载前校验归属。

> 注意：现有 `DeployManager._volume_name` 由 `session_id` 派生（「每会话内同名应用一卷」），跨会话/复制会生成新卷=丢数据。改造为按 `app_id` 派生是最难逆转的前置项。

生命周期（MVP 简化）：运行中 →（下线，保留）→（显式确认）→（删除，回收卷）；失败不显示成功。

### 5.6 权限门禁与模板

规则语义（v0.39.7 实测）：`null`=锁定（仅超管，安全默认）；`""`=公开（危险）；表达式=按条件。**注意：非空 list/view 规则是「过滤」不是「拦截」**——匿名/他人拿到 `200 + 空集`（不是 403）；create 违规返回 400；view/update/delete 不命中返回 404。

- `schema apply` 对业务表五类规则（list/view/create/update/delete）缺失即**失败**（非告警）。
- auth 表账号管理：**成员建号受 `createRule` 管**（限定管理员即可，实测 admin 200 / 普通用户 400）；`manageRule` 管已存在账号的特权操作（免旧密码改密等），**不**赋建号权；若开放账号 update，规则必须用 `@request.body.<权限字段>:changed = false` 锁定管理员/角色/权限字段。
- `blade db audit` 静态发布门禁：只拦规则缺失、明确公开标记、canonical 全登录用户宽权限、公开注册、过宽 `manageRule`、未保护文件等可确定判断的高危状态；公开表单需显式 intent + 限流。它不解释任意自定义 rule，也不宣称证明应用权限正确。
- 智能体按应用生成可重复执行的权限矩阵：至少使用匿名、普通用户 A、普通用户 B，并在有管理员角色时加入管理员；逐表以真实 HTTP/SDK 验证允许动作、跨用户读写、owner 伪造/转移和角色/权限提升。必须同时断言响应数据，不能把 list rule 返回的 `200 + 空集` 当成放行。
- 三类模板：个人数据（owner 归属，见候选表达式）、组织共享、公开提交。

个人数据表候选 rule（实测安全）：
```
list/view : @request.auth.id != "" && owner = @request.auth.id
create    : @request.auth.id != "" && @request.body.owner = @request.auth.id
update    : owner = @request.auth.id && @request.body.owner = @request.auth.id
delete    : owner = @request.auth.id
```

### 5.7 账号引导与凭据

**初始管理员领取链路**（PocketBase 只监听 loopback，创建 auth 用户需 superuser 或 manageRule）：授权边界=Blade 已登录会话+`app_id` owner 校验 → 平台经受控通道临时创建 superuser → loopback 建首个应用管理员 → 仅创建成功后 Blade API 才**原子消费**领取记录（失败不消费、可安全重试）→ 撤销临时 superuser。后续成员建号靠 `createRule` 限定管理员、重置密码靠 `manageRule`。

**凭据/superuser**：开发期 `blade db start` 默认不打印密码、凭据放会话私有目录 `0600`、排除出制品/日志/LLM 上下文；线上不长期保存 superuser，维护时临时创建→用→撤销（finally + 孤儿巡检；实测删除 superuser 后其 token 立即失效）。**离线账号策略**：默认关公开注册、管理员建号、找回=管理员重置。

### 5.8 admin 隔离：反向代理 allowlist

发布容器 = 反向代理（对外端口）+ PocketBase（loopback）。代理**默认拒绝**，按应用声明的 collection + HTTP method 生成精确 allowlist：放行静态、业务 records/auth/realtime；**显式拒绝** `/_/`、`_superusers`、`/api/backups`、`/api/settings`、collection 管理、`/api/crons`、`/api/logs`；未识别新 API 默认拒绝。代理是第二道防线，后端 rules 仍须正确。双进程 supervisor：转发 SIGTERM、任一进程死则容器失败、PB ready 后代理才接流量、两类日志分离。（spike 已用最小 allowlist 代理验证管理 API 全 403、业务放行，见 §7。）

### 5.9 沙盒集成（当前实现）

- **沙盒镜像烘焙 PocketBase v0.39.7**（`docker/sandbox-images/default/Dockerfile`）：多架构 + SHA256 固定校验 + 下载源可覆盖为内网镜像；离线可用。
- **app-dev solution 挂 `pocketbase` 本地 skill**（`solutions/builtin/app-dev/skills/pocketbase/`，role.yaml 注册）：引导智能体用目录约定起 PocketBase、设计表、从镜像复制固定版本 SDK tarball 到项目 `vendor/` 后离线安装（不访问 registry、不引 CDN）、按实际角色生成权限矩阵、发布只带结构不带数据、界面用业务语言。skill 覆盖完整能力清单 + API/鉴权用法。
- **`blade db audit` CLI**（`cli/internal/cmd/pocketbase.go` + `cli/internal/pbclient`）：确定性发布安全门禁，命中高危 exit 2 阻断；自定义 rule 语义由智能体权限矩阵验证。

### 5.10 依赖与构建

前端 SDK 固定为 `pocketbase@0.27.0`：镜像构建期通过可覆盖的 npm registry 下载、校验固定 SHA256，并烘焙到 `/opt/blade/offline-npm/pocketbase-0.27.0.tgz`；智能体复制到项目 `vendor/` 后用相对路径安装，运行期完全离线。PocketBase 二进制同样烘焙固定 SHA256、amd64/arm64、未知架构失败、许可证归档。兼容矩阵：PocketBase 版本 × SDK 版本 × 迁移工具 × 代理。

## 6. 实施计划

> 顺序：先钉最难逆转的架构边界，再做 CLI/skill。**已完成**项见勾选。

**阶段一：架构边界（前置）**
- [x] 技术 spike（v0.39.7，见 §7 与 `spike/`）
- [ ] 确认 `app_id` 复用 Factory V3 项目 ID
- [ ] 有状态发布协议 + 稳定 `app_id` 卷生命周期（改造 `DeployManager`）
- [x] 沙盒烘焙 PocketBase 二进制
- [ ] admin 反向代理 + 双进程 supervisor

**阶段二：迁移与制品**
- [ ] 迁移落地（automigrate 主路径 + 危险变更模板）
- [ ] 三类数据边界 + 制品门禁（排除 `pb_data`、secret 扫描）

**阶段三：账号/权限/凭据**
- [ ] 初始管理员领取链路（原子消费）
- [x] 权限门禁 `blade db audit`（其余 rule 门禁待接迁移）
- [ ] 凭据隔离与临时维护账号

**阶段四：备份/依赖/攻击面**
- [ ] 手动一致性备份 `blade db backup`
- [x] 依赖/构建（二进制 SHA256 多架构 + 前端 SDK 固定版本离线制品）
- [ ] 攻击面基础加固

**阶段五：实例管理/CLI/Skill/E2E**
- [ ] 开发实例身份与进程管理（按项目、动态端口、纳入 BackgroundManager）
- [ ] `blade db` 其余子命令（start/schema/query/seed/backup/logs）
- [x] `pocketbase` skill（能力清单 + API/鉴权）
- [ ] Factory V3 端到端（带登录的台账，覆盖验收场景 + 全离线）

## 7. Spike 实证结论（PocketBase v0.39.7）

隔离实例实测（脚本见 `spike/`）：

- **迁移**：管理 REST 建改表确实触发 automigrate 生成含 up/down 的迁移；空卷 `migrate up` 仅凭 `pb_migrations` 完整重建。→ 原生 automigrate 定为主路径；但文件名非确定（提交产物为源）、down 不保数据、无原生 rename。
- **在线备份**：需运行中实例；**默认落在 `pb_data/backups/` 卷内 → 必须复制卷外**；含 DB+WAL+上传文件，完整快照；恢复=在线 API、进程内重启同 PID ~2s。→ 证实「在线备份优先」发布顺序。
- **代理**：默认拒绝 allowlist 经外部端口实测——`/_/`、collections、backups、settings、logs、crons、`_superusers`（含超管登录）全 **403**；业务 CRUD/auth/realtime/health 放行。
- **权限（纠正了假设）**：候选 owner 规则安全守住；非空 list 规则是「过滤」→匿名/他人拿空集（200 非 403）；create 违规=400；view/update/delete 不命中=404；**manageRule ≠ 建号权**（建号靠 createRule 限定 admin）。
- **管理员引导**：CLI 在运行实例 dir 建 superuser 即时生效；删除后其 token 立即 401 失效（撤销即安全，无需额外吊销）。
- **附带**：PocketBase 拒绝无 TLD 邮箱；`indexFallback` 默认开（利于 SPA 路由）。

**关键验收场景**（E2E）：空卷仅凭制品恢复；制品/线上不含开发 `pb_data`/凭据；增量迁移保数据、坏迁移备份恢复不中断旧版且无双进程挂卷；跨会话重发挂原卷、复制得新空卷；五类 rule 越权矩阵（实测）；管理员领取/失效/重放；admin UI 不可达 + secret 不外泄；运行时备份一致恢复；限额触发业务可理解错误；全离线可用。

## 8. 安全考虑

物理隔离免费（每应用独立进程+卷）；应用内 rule 后端强制（默认拒绝、owner 约束）；superuser 不出开发期/不下发；备份卷外+加密；admin UI 不可达；离线合规（SDK 本地、无 CDN）；前端 CSP/输出编码防 XSS 取 token；隔离测试列 CI 必过。

---

## 附录 A：评审历史（4 轮 Request changes → 收敛）

- **第 1 轮**：方向可行但四条边界未闭合（开发态/发布制品/运行数据/平台鉴权）；确立每应用一套、结构随迁移、迁移唯一来源、鉴权语义、默认拒绝可执行门禁。
- **第 2 轮**：闭合有状态发布方向、admin 隔离、初始管理员领取、迁移降级 spike、app_id 服务端权威、break-glass 即创即销、划分 MVP/后续、删除文档明文口令。
- **第 3 轮**：修正「停机后调在线备份」为在线备份优先；代理改默认拒绝按 collection/method allowlist；补管理员创建实际调用链 + 原子消费 + manageRule；补双进程 supervisor、RPO=0 前提、临时 superuser 孤儿清理；app_id 基线与实现候选分离。
- **spike**：用 v0.39.7 实测把迁移/备份/代理/权限/账号五条边界从「待验证」变为「有证据」，并纠正若干 HTTP 语义假设（见 §7）。

## 附录 B：本地实例

联调实例：PocketBase v0.39.7 @ `/home/ai/pocketbase/`，`serve --http=0.0.0.0:8090`，Health `/api/health`、Admin UI `/_/`。superuser identity `admin@blade.local`（**口令曾明文入档，视为已泄露，需轮换**：`pocketbase superuser update <email> <新口令>`，人工执行、新值不入档）。

## 附录 C：每应用一套 vs 全局共享（决策留痕）

| 维度 | 每应用一套（本方案） | 全局共享一套 |
|------|--------------------|-------------|
| 隔离 | 物理（数据/用户/故障/性能/备份） | 仅逻辑，靠 rule+命名约定 |
| 故障 | 崩一个不连累别人 | 单点，一挂全挂 |
| 备份/恢复 | 单应用独立 | 只能整库回滚 |
| admin 边界 | 每应用独立 | 全局 superuser 通吃 |
| 新编排 | 复用 DeployManager（但有 DB 运维责任） | 需自建命名空间/token/rule 守卫 |

结论：per-app 物理隔离且复用现有部署模型；共享仅逻辑隔离且是单点，只在同组织故意共享用户/数据时才划算。
