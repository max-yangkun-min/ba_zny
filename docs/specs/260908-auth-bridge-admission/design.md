# 私有鉴权桥的前置准入（#2435 B1）

## 实际入口与本切片价值

生产入口由 `docker/runtime/nginx.conf.template` 分流：生成的 Go-owned 路由进入 18021，其余大量 `/api` 和 Socket.IO 请求直达 Python 18020。Go 的通用 fallback 仅在显式 `--dev-fallback` 下存在。Go 原生路由仍通过 Python 私有 `/api/internal/whoami` 获取可信用户身份，且每次重新验证。

因此本切片不改变 nginx 路由所有权，也不声称加一个 Go 中间件就覆盖全站。先保护所有现有 Go 鉴权调用的公共瓶颈：Python 的 whoami 在进入 PAT middleware、验证、用户初始化之前取得独立执行名额。外部 nginx 对 `/api/internal/` 的 404 封锁保持不变；Python/Go 仍只监听容器 loopback，不新增可公开调用的身份接口。

## 生命周期和错误契约

- `AuthBridgeAdmission` 是纯 ASGI middleware，在 ApiKeyAuthMiddleware 后注册，因此实际执行更靠外。它只限制 HTTP `/api/internal/whoami`（含尾斜线），OPTIONS、其他 API 和 WebSocket 不消耗这组名额。
- 每个 Python app 实例最多 20 个在途 whoami；不建立等待队列。缓存后台刷新使用下述独立容量。超额立即返回 JSON `{"detail":"authentication service is busy; retry later"}`、HTTP 429、`Retry-After: 1`、`Cache-Control: no-store`，拒绝发生在任何 verify/provision 之前。
- 正常返回、异常、任务取消都在 `finally` 释放名额；不会与未来业务执行槽共享一个池，因此 Go 请求持有业务槽再调用 whoami 时不发生同池重入。同步线程取消语义继续由原业务工作自身管理，此处不伪装线程已经停止。
- Go auth.Client 对 401/403 保持原契约，新增原样传播 whoami 的 429/503、detail 和必要响应头。其他异常状态仍映射 502。公共 header helper 供鉴权 middleware、session list/detail 和 search 使用，保留各自原来的 CORS 选择及 Set-Cookie/Vary，补 Retry-After，不透传无关响应头。转出 Retry-After 时合并 Access-Control-Expose-Headers，保留其他已公开的响应头，让跨域 SDK 也能读取等待时间；不改变 Origin/credentials 策略。
- 不新增鉴权缓存、不以 token/未验签 claims/请求自报用户分桶，也不增加 whoami 调用次数。POST 等原业务请求没有自动重放。

这组容量按 Python 进程实例计算。部署 N 个实例的 whoami 上界是 20N，缓存刷新任务另有20N，总计最多40N个逻辑鉴权执行单元，不是集群全局限额；跨 owner 的业务执行、Python 直接业务路由、Socket.IO HTTP polling 和连接/事件均留给后续预算切片。公开 version、健康探测、CORS、控制/停止请求不受这组专用容量挤占。

## 默认值与可复现实验

> **2026-11-12 更新**：本节的基准脚本随 whoami 退出一起下线（#4439）。`useLocalAuthChain` 启用后 Go 不再调用 `/api/internal/whoami`，`AuthBridgeAdmission`、该端点和 `scripts/bench_auth_bridge.py` 已全部删除。下面的数值保留为当时决策的依据，不再是可复现的命令；HTTP 预算的现行基准见 `scripts/bench_http_admission.py`。

脚本使用真实 blade-auth-client 0.4.18、whoami 路由和 SQLite 用户创建；验证器是离线桩，正常验证注入 20 ms 延迟。冷登录负载是同一首次用户 20 个并发身份请求，数量对齐既有 OAuth HTTP pool 的 `max_connections=20`，**并非生产浏览器抓包**。慢认证阶段用事件冻结验证器，再发送 128 个请求，不依赖机器快慢隐藏容量问题；取消已接纳请求后检查恢复。没有线上凭据或网络，也不读取现有数据库。

2026-09-08 本机结果：

| 候选容量 | 冷登录通过/拒绝 | 通过请求 p95 | 慢认证峰值 | 洪峰拒绝 | 拒绝平均耗时 |
| --- | --- | --- | --- | --- | --- |
| 5 | 5/15 | 34.24 ms | 5 | 123 | 0.05 ms |
| 10 | 10/10 | 28.05 ms | 10 | 118 | 0.05 ms |
| 20 | 20/0 | 32.89 ms | 20 | 108 | 0.05 ms |
| 40 | 20/0 | 32.17 ms | 40 | 88 | 0.05 ms |

全部候选只创建一个用户，取消后在途归零，下一请求 200。20 是候选中能完整接受该冷登录样本的最小值；40 增加慢认证占用，没有改善此样本的通过量。采用少量内部常量，不新增环境变量。这只是离线保护策略依据，生产正常负载、跨用户 SLO 和 OAuth 网络延迟仍须部署后验证，不能据此宣称 CPU 公平或全平台扩容。

## 验证

真实 create_app 集成测试验证 PAT middleware 不会看到被拒绝的请求，饱和时 version 仍公开可用，解除阻塞后正常响应。另测取消/异常释放与尾斜线；复用 OAuth cookie 清除和应用子域隔离回归。Go 表驱动覆盖 collection/session/query-token middleware、session list/detail、search 六个实际出口，验证 401/429/503、Retry-After、cookie 清除、detail 保留且业务 handler 不执行。


## 线上 review 修正：真实断连和 SWR 刷新生命周期

Go 的2秒超时只关闭HTTP连接，不会自动取消Uvicorn里的ASGI调用。准入层现在用一个receive泵观察http.disconnect：请求消息通过容量1的队列原样交给下游，桥当前Go GET不带body；收到真实断连且响应尚未完整发送时取消下游，等其退出后释放HTTP名额。正常响应完成后的disconnect不误取消收尾。大请求体保留有界回压，不为监控断连把body无限读入内存。

verify_and_provision_cached 的后台工作不再依赖已返回200的HTTP调用持有名额。既有singleflight表现在承载最多20个真实刷新任务，只有任务done回调才能移除，取消中的清理仍占容量；各入口共享该上限，无等待队列，也不重入whoami池。

- fresh命中行为不变。
- stale命中可返回原缓存；刷新池满时不创建更多后台任务，也不修改fresh/stale截止时间。
- hard-expired/未命中需执行刷新，满池返回429+Retry-After:1，PAT middleware明确保留此错误而不改成401。
- 前台调用者用shield等待同一任务并计数；一个caller断连只撤销自己。最后一个前台等待者离开、且任务没有SWR后台需求时才取消实际刷新。
- stale触发的后台任务保持独立生命周期；即使后来有前台等待者加入又离开，也不误取消它。前台与后台共用总20容量，不是各20。

新增回归包含24个不同stale PAT经过真实whoami的200响应后任务数仍为20、满额前台429、窗口不延长、同一singleflight两个等待者的真实disconnect、最后等待者断连时取消及清理容量、body消息保真。另用实际Uvicorn+临时TCP端口关闭客户端socket验证取消，显式执行：

```sh
uv run pytest -q -n 0 --run-e2e --timeout=30 tests/test_auth_bridge_admission.py::test_closing_real_tcp_peer_cancels_auth_without_waiting_for_oauth_timeout
```

## B1 自身的跨域错误响应

CORS 使用原有的 Origin/credentials/methods/headers 配置，注册到 ApiKeyAuthMiddleware 和 AuthBridgeAdmission 外层；统一 expose_headers=[Retry-After]。这样普通API在缓存刷新满额时的提前429，以及私有桥执行池的提前429，都具备原策略的CORS响应头，无需等待B2才能成立。真实create_app回归同时验证有/无Cookie时原有Allow-Origin行为、Allow-Credentials、Expose与Retry-After；来源和凭据策略没有扩大。

## 所有缓存调用者的繁忙协议

检索verify_and_provision_cached的全部直接调用点：ApiKeyAuthMiddleware.dispatch、resolve_api_key_user，以及Socket.IO connect的v3 PAT/JWT两支。检索resolver的全部调用点：模板媒体query-token、extension_auth的session-token/refresh HTTP，以及browser WebSocket首帧。协议转译统一由AuthRefreshBusy提供HTTP元数据、WebSocket关闭码和Socket.IO错误数据；不调整凭据解析顺序，不增加认证调用。

| 消费链 | 容量不足 | 无效凭据 |
| --- | --- | --- |
| API key HTTP middleware | 429 + Retry-After/CORS | 原401 |
| 媒体query-v3 resolver | typed异常传播，由FastAPI/CORS返回429 | 原401 |
| extension_auth HTTP resolver | 同上，保留middleware先验证的顺序 | 原401 |
| 已accept的browser WebSocket | close 1013（Try Again Later），不发送HTTP响应 | 原close 1008 |
| Socket.IO connect：v3 PAT或JWT | 标准connect_error，data含code=auth_busy/status=429/retry_after=1 | 原拒绝连接语义 |

浏览器扩展现有onclose仅把1008标为auth_failed；1013会走已有disconnected/reconnect分支，不需要新增客户端工作流。Socket.IO使用既有ConnectionRefusedError的数据通道明确临时错误，不伪装invalid credentials。新增回归覆盖媒体、扩展HTTP、真实接受后的WS和Socket.IO两种token分支，均对照invalid情况；不以已验证的HTTP异常去向WS写HTTP响应。

线上复审补齐客户端消费端：浏览器扩展的token refresh只在401等确定性失败时清理
`apiKey/auth`；429保留凭据，合并同一token的并发refresh，并在`Retry-After`窗口内
阻止自动和手动入口再次发请求，同时返回带剩余等待时间的临时错误。每次refresh捕获
serverUrl与refreshToken；login/logout/配置切换会提升generation并abort旧请求，网络返回后
也会重读当前身份，只有同generation且身份键未变化才允许保存或清理凭据、重连，避免旧
成功响应把登出状态复活或旧401删除新登录。Socket.IO 4.x
对服务端拒绝产生的`connect_error`不会自动重连，SDK提供共享的`AuthBusyReconnect`
解析`error.data`中的`auth_busy/status/retry_after`并只保留一个timer；agent-client的
SessionHub与内置Web的event bridge共同使用。连接成功、非busy错误、显式重连、断开、
dispose/destroy及socket替换都会取消旧timer，避免旧身份或已销毁消费者被延迟复活。
无效凭据仍走原有失败路径，不清理或重试策略不因临时busy而扩散到其它错误。

CI validate-python已定位并修复本PR的9个类型错误：CORS kwargs使用TypedDict保留字段类型；ASGIApp契约为Awaitable，调度使用ensure_future而不是仅接收Coroutine的create_task。验证命令与CI一致：uv run --no-sync pyright core/src/ server/src/。
