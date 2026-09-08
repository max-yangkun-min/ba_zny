# Go HTTP 鉴权行为契约

对应 [A1 #2462](https://github.com/blade-hq/blade-agent/issues/2462)，主项为 [#2461](https://github.com/blade-hq/blade-agent/issues/2461)。D1–D6 已于 2026-09-08 经用户批准；本文固定批准结果与逐入口验收矩阵，供 A2–A6 引用。本文不是实现完成或生产切流证明。

## 1. 依据与范围

源码核对基线为 BA `1e5ef7219203db35b7e1dfffafc5e6d9aded4eb1`。下文相对源码链接用于定位，判断基线行为时须读取此提交，不能将后续源码变化当作本轮已验证结果。

主项中的历史实验基于 BA `b91d7169f6393b1af330cb0f0a748d9f915917a9`、Python SDK 发布包 `0.4.18`、Go SDK `32cc1be4b4be1bb709518d7d81ed4dfae4f50f09`；blade-oauth 最新增量复核为 `2e7dfda242a5d6e77ec1a9239e0b117d57a3f3df`。数据库原型和 SDK 探针不是当前组合版本验收。本文只做源码和契约核对，不读取生产数据或原始凭证。

本轮目标：已迁 Go 的 HTTP 独立完成凭证验证、BA 用户落地、本地撤销、license 和原有 ACL，退出 Go→Python whoami 委托。Python 登录、回调、Socket.IO 传输和其余业务入口继续保留，但同步批准的用户事务及凭证语义变更。

本 PR 不做什么：不实现鉴权，不删除历史数据库记录，不迁登录 UI 或 Socket.IO 传输，不改账号 ID 或合并账号，不新增 schema、Redis、用户写入服务或部署环境变量，不发版或部署，不关闭主项。A1 完成指契约可用于实施，不要求 A2–A6 的实现测试在本文档 PR 中通过。

## 2. 已批准决策

| 决策 | 契约 | 与基线的关系 |
| --- | --- | --- |
| D1 用户落地 | Python/Go 共用完整事务，沿用现有唯一约束；已有身份绑定不能改绑。全部共享库 Python 写入者升级后，才允许 Go 写入 | 修复分步提交和跨进程竞争；不做历史数据迁移 |
| D2 历史 key | 移除所有 v3 之前的用户 API key 验证；HTTP、Socket.IO 及其他复用入口同步拒绝，不回退另一身份 | 明确删除现有能力。用户确认无人使用，不要求再次采集旧 key 使用量；不冒充生产统计 |
| D3 缓存与撤销 | 去掉外层整包认证成功 SWR；SDK 默认缓存 5 秒且不得超过 exp，各来源统一本地撤销检查；Python PAT 和 Socket.IO 握手同步 | 比基线 60/120 秒外层 SWR 更快拒绝失效身份，不迁长连接主动驱逐 |
| D4 故障 | JWT 本地验签通过且在线撤销不可达时保持现行可用性策略；PAT 无有效中心结果不确认身份；依赖故障不伪装成 401、不清登录 Cookie；license 无宽限拒绝 | 保留 JWT 撤销与 license 的不同策略；修正过载被当作无效凭证的错误映射 |
| D5 license 冷启动 | Go/Python 缓存独立；Go 无有效缓存且授权服务不可达时拒绝，不继承 Python 宽限 | 已批准的跨进程可观察差异，不引入共享宽限状态 |
| D6 验收 | 采用第 8 节所有目标；必须以固定组合版本实测，未通过时修实现或重新评审门槛 | 目标不是现有容量或完成证据 |

保留显式 SDK 缓存配置，但仍不得超过 exp；默认 10 秒中央撤销目标不适用于显式加长缓存的部署。exp 后不得复用成功缓存，重新校验仍保留 Python 现有 30 秒时钟容忍及 iat/nbf 检查，因此不承诺到 exp 立即一律拒绝。健康 OAuth 下的撤销目标只针对新 HTTP 请求；不承诺已建立 Socket.IO 连接在 10 秒内主动断开。

## 3. 共用身份与错误规则

### 3.1 身份落地

可信 `sub` 是认证系统身份，不直接等于 BA `user_id`。验证成功后，由 BA 按 `(provider, provider_user_id)` 查绑定，当前 provider 为 `casdoor`；资源 ACL 使用绑定的 BA ID。普通鉴权不得覆盖已有绑定的 `user_id`，即使另有 `users.id=sub` 也不能抢用。管理员声明不能裁剪成仅 sub/email；管理员同步、registry PAT 等仍留原有业务入口，不新增到每个 Go 请求。

依据：[用户落地与资料同步][users]、[表约束][models]、[provisioner 与配置][auth-setup]、[组织名单][roster]。

事务协议：先只读查完整绑定与资料，无变化直接返回；需要写入时在事务内重新查询，创建用户、创建绑定及本次资料同步一次提交。绑定竞争失败必须整体回滚并重新查询，不允许 `ON CONFLICT DO UPDATE user_id` 或提交孤立用户。SQLite 写路径使用 `BEGIN IMMEDIATE`，PG 使用 `READ COMMITTED`，失败后以新事务重试。

只重试相关唯一约束冲突与已知竞争：PG `23505`、`40001`、`40P01`，SQLite 相关 UNIQUE/PRIMARY KEY、BUSY 类错误；其他错误不能吞掉。重试最多 8 次，数据库阶段不超过剩余请求预算与 500ms 的较小值，短退避。`users.id` 主键、`users.username` 唯一、`oauth_accounts(provider, provider_user_id)` 唯一约束为部署前置条件；Go 不自动建表。

保留同名后缀、同基础名沿用已有后缀、avatar 为 None 时保留原值、display_name 规范化规则，只更新变化列。已有绑定指向缺失用户时按原绑定 ID 恢复，不扩大为任意数据清理。Claims 没有资料版本，不承诺旧声明永不覆盖新资料。mock key 和统计在提交后处理；last_used 合并取较大时间，不能回退，也不参与放行。

### 3.2 错误规则 E

此表适用于通用 HTTP 身份链。专用票据、登录重定向、WebSocket 首帧/握手等保留第 5 节各自的传输响应，不强制转成 HTTP JSON。

| 编号 | 条件 | 预期结果及头 |
| --- | --- | --- |
| E1 | 缺少凭证、无效/明确过期或撤销、非 v3 历史用户 key | 401，保持 JSON `detail` 包装；只有选中的 Cookie 凭证失效才清其 Cookie，显式 Bearer/query 失败不能清另一身份的 Cookie |
| E2 | 身份有效，资源不存在或 ACL 拒绝 | 保持各入口 404/403 及过滤语义，不能以 token scope 代替资源 ACL |
| E3 | SDK 上游明确 429/503 | 保留对应状态和 Retry-After；不转 401、不清 Cookie |
| E4 | 网络故障、总鉴权预算耗尽 | 按网络/预算错误类型映射 502/503，保留可重试含义；不清 Cookie。JWT 撤销不可达按 D4 单独处理，不能因此略过 license |
| E5 | 用户数据库竞争重试耗尽 / 不可重试错误 | 前者 503 + 短 Retry-After，后者 500；不得无限重试或误报身份失效 |
| E6 | license invalid，或 unknown 且无有效缓存 | 403；不清登录 Cookie，不当作 JWT 撤销 fail-open |
| E7 | 取消或容量耗尽 | 取消停止等待及不再需要的工作，不继续业务；容量拒绝保留现有 429/503 和 Retry-After 协议 |

错误头须保持 [CopyErrorHeaders / ApplyCORS][acl] 的现行边界，包括 Set-Cookie、Vary、Retry-After 及允许的 CORS 头；Retry-After 保持 expose，鉴权失败也验证跨域客户端能读取响应。当前桥不转发 WWW-Authenticate，不能将它写成已有等价行为。不得透传任意上游头。各语言对同一错误类型使用一致映射，不能将底层任意异常统一改成 401。

## 4. 凭证矩阵

每项成功均只表示身份成立，还须执行入口自己的 license 与 ACL。下表与第 5 节入口矩阵组合使用；禁止的来源不参与该入口凭证选择。`P` 编号是后续差分用例编号，不代表本文已运行测试。

| 编号 / 输入 | 可信身份与失效规则 | 来源及拒绝用例 | 源码 |
| --- | --- | --- | --- |
| P1 Bearer JWT | SDK 验证后的 sub→BA ID；验签、exp/iat/nbf、已配置撤销检查；不可达按 D4 | 缺 exp/sub、数值 sub、超出容忍窗的未来 iat/nbf、不支持算法拒绝；不能仅 decode。成功再走 E2/E6，失败走 E1/E3/E4 | [装配][auth-setup]、[Go 委托][go-auth] |
| P2 v3 PAT `sk-blade-v3-*` | 中心验证身份后落地，再查本地撤销；无本地记录的有效中心 PAT 仍可用；缓存受 exp 限制 | Bearer、允许的 query、Cookie、Socket.IO/首帧各自支持时一致；已撤销本地记录下一次请求拒绝；不能只保留中心撤销 | [PAT 中间件与共用 resolver][key-middleware]、[Socket.IO][socketio] |
| P3 Web session / 普通登录 Cookie | 中心登录态按现行 SDK 语义验证并落地；登录退出/停用不得被外层 SWR 遮住 | 区分登录会话凭证与 PAT，退出登录不等于撤销自动化 PAT；无效选中 Cookie 清对应 Cookie，网络故障不清 | [authenticate_request][auth-setup] |
| P4 明确允许的 URL `token` | 按内容执行 P1/P2/P3，身份映射不因来源改变 | 仅第 5 节允许的入口接受；不允许入口仅带 query 时未认证。显式凭证失败不能回退有效 Cookie | [Go opt-in][acl]、[Python deps][deps] |
| P5 非 v3 历史用户 key | 不产生身份，即使本地存在未撤销记录且用户存在也拒绝 | 覆盖 Bearer/query/Cookie/auth payload/首帧；在该来源参与选择的入口拒绝。不能签发、续用或通过下游换票恢复旧身份 | [旧查表分支][key-middleware]、[Socket.IO][socketio] |
| P6 SDK 授权页专用 `blade_sdk_pat` Cookie | 只接受 v3 PAT，执行 P2；成功仍受授权页原有校验 | 仅 `/api/auth/sdk/`；不得成为 `/api/sessions` 等普通 API 的环境凭证；显式无效凭证不回退它 | [Cookie 名称/Path][key-middleware]、[授权页][sdk-auth] |
| P7 多凭证与应用域 | Go 接管 HTTP 先隔离应用域 Cookie，再按 Bearer→允许的 query→Cookie 选一次 | 用 A 的显式凭证+B 的 Cookie 验证最终 BA ID；无效显式凭证拒绝。应用域调用平台 API 不得借环境 Cookie 认人；Python 媒体特例见 R12，应用代理按 R16 的凭证归属规则处理 | [应用域隔离][app-domain]、[来源选择][auth-setup] |

Bearer scheme 大小写、首尾空白、空值、非 Bearer header 用固定输入对照 Python 实际解析，修正非法输入时保持“选中显式凭证失败不得切身份”。Socket.IO 使用非空 `auth.token` 优先，否则读取配置的 Cookie；SDK 发送的同名 query 不是当前服务端独立认证入口，不能静默新增来源。

## 5. 入口矩阵

### 5.1 Go HTTP

下表除 R8 外均执行 P1–P7 中适用的凭证检查、身份落地、license 与 E。路径中的 `S` 代表 `/api/sessions/{session_id}`，方法/尾斜线/通配路径以 [路由表与装配][go-routes] 为准；`queryFallback` 是业务路由回退，不是允许 query token。通用可读 ACL 为所有者、shared 或项目成员；不能把这条规则套给 extra_info。

| 编号 / 入口 | URL token | 预期 ACL / 差分用例 | 源码 |
| --- | --- | --- | --- |
| R1 GET sessions 列表、详情、`/api/search` | 不接受 | 保持列表/搜索过滤与详情可见性；用 owner、项目成员、陌生人、无主 shared 会话验证，不改变列表业务回退 | [装配][go-routes] |
| R2 GET `S/messages`、`S/turns`、`S/history` | 不接受 | 通用可读 ACL；同一身份下流式与历史投影一致，唯一例外为 token 流式合并 | [装配][go-routes]、[ACL][acl] |
| R3 GET `S/ls` 及子目录 | 不接受 | 通用可读 ACL；仅 query 无身份应拒绝，不能因同属文件功能而放宽 | [文件读][files] |
| R4 GET `S/files/*`、`S/serve/*`、`S/download-dir/*`、`S/export` | 接受 | 通用可读 ACL；直接下载、预览、导出和跨实例 owner 路由取得同一 BA ID；P5 拒绝 | [文件读][files]、[导出][share] |
| R5 PUT `S/files/*`；POST `S/upload` 及子目录、`S/share-file` | 接受 | 仅所有者；项目成员/shared 可读不代表可写，验证 A/B 多凭证不切换身份 | [文件写][writes] |
| R6 DELETE `S/files/*`；POST rename/copy；GET `S/checkpoints` | 不接受 | 仅所有者；逐方法验证仅 query 拒绝，检查授权路径 ID 与 handler 实际路径一致 | [文件写][writes]、[装配][go-routes] |
| R7 GET `S/extra_info`、POST `S/upset_extra_info`、GET `/api/sessions/extra_info/by_task/{task_id}` | 不接受 | 读仅 owner/shared，写仅 owner，by_task 按 owner/shared 过滤；项目成员身份单独不得获得权限 | [专用 ACL][extra] |
| R8 POST `S/share`、DELETE `S/share/{token}`；GET `/api/share/{token}` | 创建/撤销不接受；公开读取是专用分享票据 | 创建/撤销执行通用身份与 license、owner ACL；公开读取保持分享开启/票据有效性/撤销及原有状态，不新增用户认证或 license 门 | [分享][share] |

### 5.2 Python 与独立通道

此表列出同步共用代码时容易遗漏的入口，保留各自业务职责。license 栏明确区分通用链与没有调用该门的专用入口；D4 不授权给所有旁路新增 license，也不授权移除现有门。

| 编号 / 入口与输入 | 身份、license、ACL / 预期响应及用例 | 源码 |
| --- | --- | --- |
| R9 `/api/auth` 登录/回调/当前用户；登录 Cookie 与授权码 | 留 Python SDK 路由，成功 provision 使用 D1 的 BA ID；保留登录/退出/重定向、Cookie 属性及原路由 license 边界，不把所有 auth 白名单视为公开数据。验证老绑定 sub≠BA ID，登录与 Go 首访返回同一用户 | [app 装配][app]、[SDK 装配][auth-setup] |
| R10 API key HTTP middleware；Bearer 或授权页 P6 | v3 验证/落地后保留 Claims 与本地撤销，登记原 lease；后续 authenticate_request 执行 license，业务 ACL 仍归路由。非 v3 401，不执行后续 handler；上游忙按 E3 而非清登录态 | [middleware][key-middleware]、[通用链][auth-setup] |
| R11 Socket.IO connect；`auth.token` / 配置 Cookie | P1/P2/P3→D1→本地撤销→现有 license；失败拒绝握手，忙保留 AuthRefreshBusy 的可重试协议；事件资源 ACL 不变。验证显式旧 key+有效 Cookie 仍失败；重连重验，已连接主动驱逐不在本轮 | [connect][socketio]、[提取器][auth-setup] |
| R12 GET `/api/app-dev/templates/{owner}/{slug}/media/{media_path}`；query 与 header | 精确路径的有效 v3 query 可优先于另一有效 header key；非法 header key 仍先拒绝。只按最终 query 用户登记一次容量；旧 query key 拒绝。resolver 分支无独立 license 调用，保留现状；普通分支经通用链，资源响应保留 Hub 状态 | [媒体分支][media]、[延后登记][admission] |
| R13 `/api/auth/extension` session-token/refresh 的 Bearer；authorize/revoke 的允许 query；授权码交换 | 共用 resolver 的入口执行 P2/P5，本地撤销一致；保留一次性码/redirect 校验及各分支原 license 边界，不能把 refresh 的旧 key 换出新 PAT。`/api/browser-extension` sessions/send/stop 仍经通用链、原资源权限，E 适用 | [扩展授权][extension]、[扩展聊天][extension-chat] |
| R14 `/api/browser/ws` accept 后首帧 `{type:auth, token, client_id}` | 10 秒内首帧 P2 验证并登记到 BA 用户的浏览器通道；不接受任意 JWT/Cookie 替代首帧 key。非 v3/无效输入 close 1008；忙沿用可重试 close；本入口无独立 license 调用，不新增。验证外部有效 v3 无本地记录仍可连接 | [浏览器通道][browser] |
| R15 `/api/sessions/{id}/browser/stream`、`app-mirror/stream`；`/api/daemon/instances/{id}/cli-sessions/{sid}/stream` | Header/允许 query/Cookie 经 authenticate_request，执行 D1、license 与会话/实例 owner 检查；鉴权或归属失败按原握手拒绝/1008。保持 browser 自愈 1013 与上游连接失败语义，不把所有失败改成身份过期 | [browser stream][browser-stream]、[mirror][mirror]、[daemon 路由][daemon] |
| R16 `/proxy/{session_id}/{port}`、`/app-proxy/{label}` 的 HTTP/WebSocket | 不允许 query token；session proxy 检查 owner，published app 按原入口规则。已知平台 `sk-blade-*` 凭证失败直接拒绝，不能回落 Cookie；其他应用 Bearer 仅在 401 后按 #2483 回落 Cookie，依赖故障不回落。统一解析 Bearer 空白，验证成功的平台 Bearer 在 HTTP/WS 转发前剥除，应用 Bearer/Basic 原样转发；保留登录 challenge、环境 Cookie 隔离与 token query 剥除，不新增用户转发头 | [端口与应用代理][proxy] |
| R17 `/api/auth/sdk/` authorize/confirm 与 token exchange | P6 仅授权页；通用身份及 license 后保留 origin/确认/一次性授权码绑定。token exchange 使用原授权码协议，不要求再带普通登录凭证，不扩大 Cookie Path | [SDK 授权][sdk-auth]、[P6][key-middleware] |
| R18 组织名单落地；可信组织成员 sub | 经组织服务得到的身份进入同一 D1 协议，返回 BA ID 而非直接使用花名册 ID；此函数不是 HTTP 验凭证或 license 门。与登录/Go 首访并发时不产生重复用户或改绑 | [名单][roster]、[UserDB][users] |
| R19 公开 API 与专用传输：`/api/version`、health、frontend_config、app-runtime events、`/api/daemon/transfers` | 保留各入口公开/专用校验，不将 middleware 白名单等同于无校验。version 公开且字段不改；events 校验发布应用身份；transfers 校验票据与 transfer_id 配对，不落地 OAuth 用户、不套普通 license。票据限定一笔传输，可分块/查询/续传，不能改成一次 HTTP 使用即失效；跨传输使用或清理后访问拒绝 | [白名单][key-middleware]、[传输票据][transfers]、[传输存储][transfer-store]、[app][app] |
| R20 `/ws/daemon?key=...` 设备连接 | daemon_store 验证设备 key 取得 BA ID；它不是 D2 的历史用户 API key，也不是 R19 传输票据。缺 key/无效 key/缺 machine_id 保留 4001/4002/4003；不迁入 OAuth 或新增 license 门 | [设备连接][daemon-ws] |

专用通道的成功码/关闭码不能凭 HTTP 错误表推断。R15/R16 在 accept 前拒绝时，访问日志可能显示 HTTP 403，测试应同时核对未建立连接、close 意图与下游未调用，不能只断言网络上一定收到 1008。

### 5.3 消费方

| 编号 / 消费方 | 输入与预期差分 | 源码 |
| --- | --- | --- |
| C1 agent-client / agent-react | BladeClient 显式 token 和 Cookie 身份分别测；Socket.IO 初连/重连读取当前 token；REST 历史与流式归属相同；429/503 不误登出。agent-react 消费同一 client，不另造认证判断 | [BladeClient][client]、[socket][client-socket]、[React provider][react] |
| C2 内置 Web（含专业设计工作台） | 与 C1 同一身份/权限结果，覆盖会话选择、历史加载、实时消息；改共享认证行为同时查 SDK 与内置端，不能靠单端兜底遮住错误状态 | [Web client][web-client]、[event bridge][web-socket] |
| C3 浏览器扩展 | Bearer API、OAuth refresh、首帧浏览器通道、共享聊天 UI 分别覆盖 R13/R14/R11；非 v3 被拒绝，429/503 不清已有登录态 | [扩展认证][extension-client]、[BA client][extension-ba] |
| C4 直接链接与下载 | file/serve/download-dir/export 及模板媒体按 R4/R12 的来源规则；A token+B Cookie 使用规定的最终身份；已保存 URL 重访、撤销后访问、跨域错误头均验证 | [文件打开][open-file]、[文件预览][preview-file] |

## 6. 配置、SDK 与 license

Go 读取与 Python 相同的配置优先级：显式 `OAUTH_CONFIG_YAML_PATH`→镜像默认→仓库默认；非 mock 内部 OAuth 地址由 `BLADE_SERVICE_OAUTH_URL` 覆盖。YAML 显式值优先，旧平铺 env 只补缺失项；不得直接使用 Go SDK DefaultConfig 代替部署配置。比较 revocation_check、Cookie 属性、issuer/audience/allowed_clients、配置版本、相对 mock_users_file；未知 verify 模式启动拒绝，不偷改 off/enforce。

[blade-oauth #157](https://github.com/blade-hq/blade-oauth/issues/157) 与 [#158](https://github.com/blade-hq/blade-oauth/issues/158) 是 SDK 校验、exp、mock、context、过载类型和有界回源的前置修复。Go SDK v0.4.18 已发布但不能视为合格实现。A2 记录实际消费的固定发布版本；正式组合验收不能只使用未发布源码，也不能只关联关闭的 issue。

mock JWT 使用 Python 0.4.18 的固定测试公钥；PAT 覆盖配置的 -1/-2 用户及文件来源，不依赖跨进程注册表。生产禁止 mock。开发 license 旁路须同时满足开发代码存在、非 production、现有 BLADE_DEV_LICENSE_UNLOCK 签名有效且未过期，不能仅凭 mock 开启。Go 开发 build tag 与正式构建分开；现有 bdlu2 的 secp256k1、SHA-1、原始 r||s、排序紧凑 UTF-8 JSON 使用跨语言 golden 对照，不更换算法或签发格式。

license 只缓存 valid，按请求 token 分开，最多 300 秒且受可解析 exp 限制；未过期 valid 命中直接使用，不回源。unknown/invalid 不作成功缓存，无有效缓存依据则拒绝。Go/Python 缓存独立；调用已配置的内网 license API，使用现有服务地址/凭证，不在用户数据库事务内调用。依据：[license 客户端][license]、[开发旁路][dev-license]。

## 7. 容量与执行顺序

普通受保护 Go HTTP：全局准入→凭证验证/本地撤销→BA 用户解析→可信 BA ID 登记→license→ACL/业务。沿用现有 ordinary 64/每用户20、control 8/每用户2、transport 64 的预算分类及 lease，不新增重复用户池；Python 另有 auth 20，私有 whoami 桥 20 不等于所有 Go 请求的新上限。

迁走 [client.UserID][go-auth] 时，必须迁移其中的 AdmitVerifiedUser，且证明请求处于原 wrapper 中；无 lease 时该调用会直接成功，保留函数名不能证明保护生效。同一 lease 同用户重复登记幂等；不能占 A 用户容量后再切 B。模板媒体 R12 推迟登记至最终用户。

owner 源实例路由查库前受全局准入保护，代理完整响应/取消后释放；本地 native wrapper 复用 lease，目标实例独立鉴权。保留防循环机制，不把路由头当作可信 user_id。SDK 回源须有界且正确取消，但独立回源上限不替代请求生命周期预算。Socket.IO transport 限额不等于长连接事件用户配额。依据：[Go 装配][go-routes]、[Go lease][go-admission]、[Python 登记][admission]。

## 8. 验收与交付证据

### 8.1 必须执行的用例与目标

后续实现须将 P/R/C 编号映射到仓库中的测试或可复验集成记录；本文中的输入/预期就是验收定义，不以“JWT 测过了”代替入口覆盖。等价迁移以固定 Python 基线作对照；D1/D2/D3、SDK 错误修正和 D5 明确差异以本文为 oracle，不要求复制已批准删除的行为。

| 用例组 | 必须记录的结果 |
| --- | --- |
| 身份事务 | SQLite/PG：同身份首次并发、sub 被占用、不同身份同名、旧绑定 sub≠BA ID、绑定缺用户、创建后故障回滚、资料变化与无变化快路径；两种语言混合并发，返回同一绑定 ID，无错绑/孤立新增 |
| 凭证与入口 | P1–P7×适用的 R1–R20，成功/失效/故障及错误头；非 v3 活跃历史记录也拒绝；v3 无本地记录可用、撤销记录拒绝；C1–C4 同一用户及原权限；不记录凭证原文 |
| 故障隔离 | 测试环境阻塞 Python 事件循环 30 秒，受测 Go 请求 whoami 调用数为 0；已有、首次、冷缓存用户均覆盖 |
| 热请求 | 固定 100 用户，50 RPS、最多 50 在途、持续 60 秒；小会话详情成功率≥99.9%，p99≤500ms |
| 冷请求 | 健康本地依赖下 20 并发首次身份请求在 2 秒总鉴权预算内完成；依赖过慢明确拒绝，无无限排队 |
| 失效 | 默认缓存、健康 OAuth 下新 HTTP 请求中央退出/撤销/停用≤10秒；本地 key 撤销下一次请求生效；另测 exp、30 秒容忍与显式缓存配置边界 |
| 取消与过载 | 取消后 1 秒内释放等待者及不再需要的回源；多个共享等待者取消一个不破坏其余；429/503 不误登出；队列、内存、连接不持续增长 |
| license | valid 缓存命中/到期、invalid、unknown 冷/热缓存、Go 重启/首次跨进程访问；无缓存不可达拒绝，不借 Python 宽限 |
| 离线与开发 | 断公网、内网 OAuth 可达时真实模式可用；mock 双用户 JWT/PAT 互认；正式构建不能启用开发旁路 |
| 真实分流 | 除 Go 直连，还测本机 nginx example + compose 的路径/方法归属、Origin/Cookie、Retry-After、Socket.IO fallback、内部路径屏蔽；routes/maps/proxy 配置保持同源 |

现有测试定位入口：[provision][test-provision]、[组织名单][test-roster]、[HTTP 容量][test-admission]、[忙协议][test-busy]、[浏览器通道][test-browser]、[Go 鉴权][test-go-auth]。它们是扩展测试的起点，不代表覆盖了上述新契约。

### 8.2 依赖与发布前置证据

| 工作包 | 输入 / 完成边界 |
| --- | --- |
| A1 #2462 | 本文固定 D1–D6 和入口/输入/预期/差分矩阵，文档 PR 评审通过即可完成；不把未做的生产检查算作已完成 |
| A2 #2463 | 消费包含 SDK 修复的固定发布版本，交付凭证、配置、缓存与错误适配 |
| A3 #2464 | Python/Go 共用事务协议及混合数据库测试；全部 Python 写入者实际升级另留部署证据 |
| A4 #2465 | license、配置与开发构建对照；不依赖共享缓存 |
| A5 #2466 | 集成 A2/A3/A4 与已合并 #2457 的容量保护；先测试接线，A6 验收后才进入获授权切流 |
| A6 #2467 | 固定候选组合、硬件、负载和配置，完成第 8.1 节；生产切流后另做复验 |

发布前尚需只读核对目标库约束/异常计数及有效 OAuth/Cookie 配置，确认所有共享库 Python 写入者使用 D1 协议；本次未采集这些证据。旧 key 无人使用以用户确认作为 D2 决策依据，不自动删除数据库记录。若目标环境暴露契约外需求再明确决策，不自动加兼容。

切流前必须 A6 组合验收通过且获得部署授权。撤回 Go 切流时保留 Python 幂等修复，不能回退到旧 Python 覆盖绑定与 Go 新协议混跑。whoami 消费者清零后才删私有端点/专用保护，公共 `/api/internal` 屏蔽仍保留；登录、Socket.IO、管理员及后台 PAT 的在用代码不删除。主项保留实现、上线与复验进度，不能因 A1 完成关闭。

[users]: ../../../server/src/blade_agent/server/auth.py
[models]: ../../../server/src/blade_agent/server/db_models.py
[auth-setup]: ../../../server/src/blade_agent/server/auth_setup.py
[roster]: ../../../server/src/blade_agent/server/routes/_org_directory.py
[go-auth]: ../../../ba/internal/auth/client.go
[acl]: ../../../ba/internal/auth/middleware.go
[key-middleware]: ../../../server/src/blade_agent/server/api_key_middleware.py
[socketio]: ../../../server/src/blade_agent/server/socketio_handlers.py
[deps]: ../../../server/src/blade_agent/server/deps.py
[app-domain]: ../../../ba/internal/auth/app_domain.go
[go-routes]: ../../../ba/internal/server/server.go
[files]: ../../../ba/internal/server/workspace_files.go
[writes]: ../../../ba/internal/server/workspace_write.go
[share]: ../../../ba/internal/server/export_share.go
[extra]: ../../../ba/internal/server/session_extra_info.go
[app]: ../../../server/src/blade_agent/server/app.py
[media]: ../../../server/src/blade_agent/server/routes/app_dev_templates.py
[admission]: ../../../server/src/blade_agent/server/http_admission.py
[extension]: ../../../server/src/blade_agent/server/routes/extension_auth.py
[extension-chat]: ../../../server/src/blade_agent/server/routes/extension_chat.py
[browser]: ../../../server/src/blade_agent/server/browser/routes.py
[browser-stream]: ../../../server/src/blade_agent/server/routes/session_browser.py
[mirror]: ../../../server/src/blade_agent/server/routes/session_app_mirror.py
[daemon]: ../../../server/src/blade_agent/server/routes/daemon.py
[transfers]: ../../../server/src/blade_agent/server/routes/computer_transfers.py
[transfer-store]: ../../../server/src/blade_agent/server/computer_transfer_store.py
[proxy]: ../../../server/src/blade_agent/server/routes/session_port_proxy.py
[sdk-auth]: ../../../server/src/blade_agent/server/routes/sdk_auth.py
[daemon-ws]: ../../../server/src/blade_agent/server/socketio_daemon.py
[client]: ../../../web/packages/agent-client/src/blade-client.ts
[client-socket]: ../../../web/packages/agent-client/src/socket.ts
[react]: ../../../web/packages/agent-react/src/context.tsx
[web-client]: ../../../web/apps/web/src/agent/api/client.ts
[web-socket]: ../../../web/apps/web/src/agent/sockets/event-bridge.ts
[extension-client]: ../../../browser-extension/src/bg/auth.js
[extension-ba]: ../../../browser-extension/ba-client.js
[open-file]: ../../../web/apps/web/src/agent/lib/open-session-file.ts
[preview-file]: ../../../web/apps/web/src/agent/lib/session-file-preview.ts
[license]: ../../../server/src/blade_agent/services/license_client.py
[dev-license]: ../../../server/src/blade_agent/services/dev_license_unlock.py
[go-admission]: ../../../ba/internal/admission/http.go
[test-provision]: ../../../tests/test_auth_provision.py
[test-roster]: ../../../tests/test_org_directory.py
[test-admission]: ../../../tests/test_http_admission.py
[test-busy]: ../../../tests/test_auth_busy_protocols.py
[test-browser]: ../../../tests/test_browser_channel.py
[test-go-auth]: ../../../ba/internal/server/auth_overload_test.go
