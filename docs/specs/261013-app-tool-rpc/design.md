# 应用工具双向 RPC 设计

## 边界与覆盖

BA Go gateway 拥有 `/api/app-tools/connect` WebSocket 入口、鉴权、在线连接及跨实例路由。SDK 提供 `client.connectToolProvider()`，PA 按会话注册处理函数。Python 仅在创建、refresh、配置 PATCH 的冷路径将已认证 user_id 与来源交给 Go discovery，不增加工具调用热路径或同步 IO。

第三方 HTTP/SSE MCP 和商店插件保留。新增来源地址 `blade-rpc://<providerId>`，沿用 mcp_sources 的来源 ID、bearer_token、工具白名单及现有目录校验。providerId 使用应用持久化会话 ID；应用重连保持该 ID 和来源凭据。来源凭据和 BA 用户令牌分别用于来源授权与账号鉴权，不写入 URL、Redis key 或日志。

## 协议

WebSocket 握手的 Sec-WebSocket-Protocol 请求头携带 `blade-rpc` 和 `blade-bearer.<base64url 用户令牌>`。BA 在升级前通过现有鉴权链确认用户，无凭据或鉴权失败立即返回 401；响应仅协商固定 `blade-rpc`，不回显凭据。首条 JSON-RPC 2.0 请求 `provider/register` 携带 providerId、capability，返回注册成功；SDK 收到成功才允许创建或同步 BA 会话。后续 BA 发起 `tools/list` 和 `tools/call` 请求，应用返回相同 ID 的 result/error。`tools/call` 额外携带可信 sessionId；用户身份、来源凭据由服务端路由绑定，不取业务参数。`notifications/cancelled` 携带 requestId；SDK 向 handler 提供 AbortSignal。WS 控制帧负责存活检测，不提供通用任意方法调用。

Go 通过进程内 MCP adapter 接入已有 Dispatcher，保留实时会话所有权、来源撤销、工具白名单与 schema 校验，runner 不增加第二套调用路径。adapter 每次 tools/list 查询在线 provider，不把工具定义冻结在池化连接中；应用重连更新定义后仍沿用同一校验链。adapter 不提供资源、文件授权等额外能力。

## 跨实例与生命周期

复用 BLADE_RUNNER_REDIS_URL，不增加配置项。用户、providerId、capability 的组合哈希作为 registry key；SET NX 建立短租约，同一来源只有一个在线连接。连接持有实例订阅唯一的 Redis Pub/Sub 通道。调用方建立临时响应订阅后再发布带 deadline 的请求；不持久化或重放。实例间取消同样经 Pub/Sub 转交。断线立即释放租约；进程退出由租约过期处理；持有连接的实例续租失败就关闭连接。

应用连接与会话流统一归入现有 transport 准入池，不占普通 HTTP 或每用户请求额度；Go 路由前置准入与鉴权后的准入复用同一 lease。每个连接有有界并发调用与串行 WS 写入。超时、取消、断线返回明确错误，不自动再调用。业务可能已经提交而响应丢失，不能承诺取消回滚；PA 原 tool_receipts 与 requestId 继续承担业务幂等。

RPC 请求沿用调用方 deadline；仅未指定时使用现有插件工具默认 25 秒预算。SDK 地址使用与 REST 相同的路径拼接规则，保留部署前缀。

SDK 每次重连重新鉴权/注册，旧连接调用全部失效；只恢复连接，不重放工具调用。dispose 清理连接、计时器和取消信号。PA reset/retire 关闭对应 provider；重启恢复已有主助手与活动任务。终态 worker 释放 provider，追加任务时重新注册；主助手保持连接。空闲历史 worker 在追加时建立连接。

## HTTP 与安全

删除 Python 对 HTTP 仅允许 localhost 的校验以及 Go 将 HTTP 与公网地址绑在一起的判断；仍限制 HTTP/HTTPS、禁止 URL 用户凭据/query/fragment，保持 DNS pinning、重定向阻断与私网部署 allowlist。新增 RPC 来源必须使用合法 providerId 和来源凭据。应用连接只接受握手请求头中的显式 bearer token，不使用 URL token 或浏览器环境 cookie。

## 验收

Go 测试覆盖实际 WebSocket 注册、跨实例 Redis 转发、错误账号/凭据、重复连接、断线、取消和 MCP Dispatcher 接线。SDK 测试覆盖注册先于 ready、调用/结果、断线不重放及 dispose。PA 复用原业务回归，经工具处理函数验证主/worker 白名单、重置和幂等。Python 覆盖创建/refresh/PATCH owner 传递及 HTTP 校验。构建、类型生成及 nginx 路由 parity 验证公开接线。

预览 BA 尚未支持新通道，仓库实现和本地真实协议验收不能冒充预览部署验收；上线需要包含本改动的 BA，再启动 PA。

## 本地验证证据

- Go：apprpc、sessionmcp、server 全包回归通过；新增跨实例/取消/Dispatcher/路由用例在 race detector 下通过。验证真实 WS 注册、Redis 转发、同账号重复连接、错误账号/来源凭据、工具白名单、schema 校验与实时来源撤销。
- SDK：全量 650 passed、2 skipped；provider 6 项回归验证注册 ready、HTTP→ws、工具结果、取消、断线不重放、后端切换与 dispose。
- PA：29 passed；沿用消息发布/委派/附件/重置/幂等回归，并验证文件读取时取消后不提交发布与回执。
- Python：session_mcp、session_configuration、skill_mcp_runtime、cluster_nginx_config 共 78 passed、17 skipped；跳过项为既有环境相关检查。创建/refresh 使用已认证 owner，配置更新使用内部 owned payload 的 user。
- 本地临时集成 fixture 使用实际 Node 原生 WebSocket、SDK、Go gateway、Redis 与 PA SQLite/工具处理函数，主助手发布及重复请求、委派、worker 发布、错误 sessionId 拒绝均通过。未调用远端模型或生产沙盒。
- PA/SDK production build、类型检查、生成 REST 类型、公共 API 报告、nginx 产物 parity、frozen/offline 依赖安装、相关 lint/vet 通过。
- 未验收：预览部署后的真实模型/沙盒任务；需要单独升级 BA，当前未执行部署。

## Review 收尾

显式 `setToken(null)`/logout 用 null 覆盖构造参数令牌，而不是回退到旧 token；因此 provider 会立即关闭。SDK error 通知异常不影响关闭/重连。对应回归验证构造 token 的退出登录、旧 provider 不再 ready，以及 error listener 抛异常后仍能重连和 dispose。

用户确认 PA 尚未上线，不考虑旧 HTTP 回调任务的向前兼容；删除 HTTP 入口，不增加迁移前提或兼容分支。终态 worker 的 provider 释放属于新版正常生命周期，追加时重新注册。

按用户进一步确认，PA 未上线，不保留旧工作空间迁移：删除 ensureWorkspace 的历史会话重绑、workspace_bindings/legacy_path 数据结构及启动缺口扫描。新会话创建时直接加入按用户持久化的分组，工作空间上下文从 workspace_groups 读取。方案更新同步、业务幂等、正常断线重连与重置是当前版本行为，不作为历史兼容删除。

RPC scheme 判定复用 URL 解析结果，大小写不绕过 sandbox 范围；附件下载使用调用的 AbortSignal，包含响应体读取。真实本地 HTTP 响应流在读取首块后取消能立即终止，不保留后台下载。

合入 main 的可靠投递功能后，按同一无兼容要求删除旧 delivery marker 发送/核对与 deliveryVersion 分流。只保留 SDK PreparedSend 持久化后联网、按同一 requestId 重试和完成关联。
