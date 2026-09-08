# A2：凭证与配置适配

对应 #2463，依赖已批准的 [行为契约](behavior-contract.md)。本切片为 A5 提供可独立测试的 Go 凭证组件，并同步 Python 的 D2/D3；业务路由仍使用现有 whoami 桥。用户数据库事务由 A3 #2464 实现，license 由 A4 #2465 实现，A5 #2466 负责完整请求链装配。

## 固定依赖与职责

Go 固定消费 `github.com/blade-hq/blade-oauth/sdk/go v0.4.19`，发布 tag 对应 `c0fc611abd81cb74ae4ffe958805c37af654d529`，包含 BO #157/#158。私有模块下载使用 #2478 的构建凭据机制，不使用 `replace`、vendor、复制 SDK 源码或新部署环境变量。Python 保持锁文件中的 `blade-auth-client==0.4.18`。

本地核对发现，Python **实际 0.4.18 发布包**的 HTTP deps 没有 `session_client` 参数；不透明 Web session (`sk-blade-v3-web-*`) 与 PAT 一样通过 `/api/v1/pat/userinfo` 验证，但登出生命周期不同。旧 BA 用 inspect 尝试兼容一个发布包中不存在的参数，本切片删除该分支，不把未使用的接口当作当前行为。

| 组件 | 负责 | 不负责 |
| --- | --- | --- |
| `LoadConfig(repoRoot)` | 相同 YAML 路径发现、旧 env 仅填缺、Python 默认值、配置版本及 mock users 文件 | license 配置、登录 UI、数据库建表 |
| `SelectCredential` | 应用域 Cookie 隔离后，Bearer→允许的 query→配置 Cookie 选择一次 | 判定业务路由允许 query；SDK 授权页专用 Cookie 不进入普通 Go API |
| `CredentialVerifier.Verify` | 调 SDK 验证，保留 Claims、来源及 JWT/PAT/Web session 类型，映射 BA 错误 | BA user_id、本地 PAT 状态、容量登记、license、ACL |
| Python `verify_and_provision` | 在途任务合并和 auth 20 容量，调用现有 SDK 与 BA provisioner | 缓存完整认证成功结果、后台 SWR 刷新 |
| Python `require_current_user_key` | 各来源统一拒绝历史用户 key 和本地撤销 | daemon 设备 key、传输票据 |

`VerifiedCredential.Claims.Sub` 仍是外部身份；A5 必须调用 A3 用户映射得到 BA ID，不可直接拿 sub 检查会话。Claims 中的角色、管理员、audience 等声明保留，不裁剪成 sub/email。原 token 只保留于当前请求的短生命周期值，禁止日志和可信转发身份头。

## 执行与缓存

Go `Verify` 最多等待 2 秒，也服从调用方更早的截止时间。A5 应在整个认证链外建立同一 2 秒预算，保证 SDK→用户数据库→license 不各自重新获得 2 秒。A5 启动必须调用 `LoadConfig`：与 Python 一样，production 禁止 mock，并要求已有 OAuth 服务 URL 和 license 服务凭据均已配置；不能等第一个请求才发现启动形态无效。初始化后由进程生命周期调用 `Start(ctx)`，关闭时调用 `Close()` 停止 JWKS 刷新、取消并等待剩余验证工作；借用 HTTPClient 时由其所有者管理连接池。

SDK 的短缓存只覆盖凭证验证，不缓存本地用户、撤销和 license。PAT 默认 5 秒且受 exp 限制；JWT 保留 30 秒时钟容忍。显式 `revocation_cache_ttl_seconds: 0` 在 Python 表示不复用缓存，而 Go SDK 把零解释为默认 5 秒，因此加载时转换为负 TTL，使在线撤销保持启用且不复用结果。JWKS 的显式零 TTL 也转换为负值，保留每次刷新语义。

Python 删除 60/120 秒整包 SWR 和对应环境变量读取，保留 20 个在途不同 token 的工作槽与相同 token 合并。一个等待者取消不取消其他等待者；最后一个等待者退出则取消工作。HTTP 通用链、PAT middleware、Socket.IO 使用同一入口。SDK 内部缓存继续负责 5 秒回源合并和 exp 边界。

A5 的最终顺序仍为：全局准入 → SDK 验证/本地撤销 → 用户映射 → 原 lease 登记可信 BA ID → license → ACL。A2 不新增全局或用户容量池；现有 Python middleware、通用链和模板媒体的登记位置保留。

## 凭证与错误

- 只接受 v3 用户 key；即使旧格式存在活跃本地记录也不能认证，不换成 Cookie 身份。删除旧 key 专属的下游服务身份转换。设备 key 和传输票据不改。
- 重复 query token 与同名 Cookie 均按 Python 规则取最后值，最后空值覆盖前值；非法 query 转义保留为选中的无效凭证，不回退 Cookie。避免重复参数或父域/host-only Cookie 并存时迁移后改变身份。
- Bearer scheme 不区分大小写，首尾空白归一化。明确的空 Bearer 返回 401，不能回退到 Cookie。非 Bearer 应用认证头继续交原业务处理。query 仅在允许入口参与选择。
- Python 模板媒体保留其精确路径的 query key 优先特例；非法 header key 仍在 middleware 拒绝，只对最终用户登记一次容量。
- Python 在 v3 验证前后检查本地撤销，覆盖验证期间发生的撤销；无本地记录的中心有效 PAT 仍可用。Go 本地 PAT 查询由 A3/A5 装配，必须逐请求执行，不受 SDK 缓存遮蔽。
- 401 只在选中 Cookie 失效时清该配置 Cookie；Bearer/query 失败不清其他身份的 Cookie。429/503 保留状态和 Retry-After，网络/格式异常为 502，预算耗尽为 503；取消不继续业务。
- Python SDK 0.4.18 把 PAT 429 归为无效凭证，且不拒绝刚收到的过期 PAT payload。BA 的共享 HTTPClient response hook 在 SDK 分类前保留 429/503，并检查中心 PAT payload 的主体、类型及可选 exp。无 exp 的永久 PAT 保持可用；格式异常为 502，明确过期为 401。`/oauth/introspect` 不经过该错误改写，保留 D4 的 JWT 撤销故障策略。Python SDK 自行创建 JWKS 客户端，其回源错误从 `JwksUnavailableError` 的实际 cause 恢复 429/503 与 Retry-After，其余网络/格式错误为 502。
- `UpstreamError` 复用已有 `detail` 包装与 `CopyErrorHeaders`；只输出允许的头，Retry-After 对跨域客户端保持 exposed。

## 验证映射

| 契约 | 仓库验证 |
| --- | --- |
| P1：sub/exp/iat/nbf、RS256、30 秒容忍、角色声明与 D4 | `ba/internal/auth/credentials_test.go` 的 JWT 测试，真实 SDK+临时 RSA/JWKS/introspect |
| P2/P3/P5、E1/E3/E4 | 同文件的 PAT/Web session、旧 key、上游状态/格式、Cookie 属性测试 |
| P4/P7、应用域隔离 | `TestCredentialSources` 与既有 `app_domain_test.go` |
| D3/E7、SDK生命周期 | Go race 测试覆盖并发合并、预取消、工作中取消、截止时间和 Close；Python `test_auth_refresh_capacity.py` 覆盖共享工作等待者和容量 |
| 配置发现/优先级、版本、mock 用户文件 | `ba/internal/auth/config_test.go` |
| Python 固定 mock JWT 与双用户 PAT | `TestPythonMockJWT` 与 mock config 测试；JWT fixture 仅使用 Python SDK 内置测试私钥生成的公开测试身份，固定 iat/exp，不含私钥 |
| R10/R11/R12/R14、各来源本地撤销与错误 | `test_auth_credentials.py`、`test_auth_busy_protocols.py`、`test_http_admission.py`、`test_browser_channel.py`、`test_server_socketio_handlers.py` |
| 原桥与 HTTP 容量保护 | `test_auth_bridge_admission.py`、现有 Go auth/server 测试 |

这些是 A2 组件和 Python 入口回归，不是 A5/A6 的全路由、nginx、SQLite/PG 混合用户写入或阻塞 Python 的完整候选组合验收。首次用户与 license 的独立化要在 A3/A4 接入后证明。

## 已知上游限制与非目标

BO [#160](https://github.com/blade-hq/blade-oauth/issues/160) 记录一个新复现：Go 0.4.19 对异常数值 `name/picture/preferred_username` 会转成字符串，Python 0.4.18 将其视为缺失。合法字符串资料不受影响；sub 已有独立严格检查，这不是身份绕过。本 PR 不为异常资料复制 JWT 解析或修改 SDK；A3/A5 对合法资料适配时将空 Picture 映射 nil，异常资料完全等价性由该 SDK issue 跟踪。

本 PR 不做：用户事务/schema、license 实现、Go 生产路由接线、删除 whoami、登录 UI/Socket.IO 传输迁移、历史数据库清理、发版或部署。A3 中 mock 自动创建 PAT 不得恢复已撤销记录，组合时需确认该修复已包含。主项 #2461 继续跟踪组合验收和部署证据。

## 真实模板对照

线上评审指出 server/box 模板同时写了 `mock: false` 和 `mock_login_page: true`。锁定 Python 0.4.18 实际加载也会拒绝该组合，因此保留两边一致的校验，修正 server/box/example 三份真实模式模板；mock 模板不变。Go 与 Python 回归直接加载四份仓库 YAML，避免配置解析器升级时只测人工构造片段、漏掉真实交付模板。

## 与最新主分支应用代理的集成

#2483 已在主分支恢复应用自己的 Bearer 验证失败后回落平台 Cookie。A2 将通用身份入口、API key middleware 与代理的 Bearer 提取统一到 `extract_bearer_credential`，使 HTAB/首尾空白的验证结果与转发剥头判定一致。已知平台 `sk-blade-` 命名空间即使过期、撤销或已退役，也不会变成应用凭证：其 401 直接拒绝，不选择 Cookie 用户，也不转发该 key。

其他应用 Bearer 的 401 回落和 Basic 原样转发继续按 #2483 保留；502/503 不回落。R16 已同步该边界。`test_session_port_proxy.py` 使用真实 BA 身份链与 auth harness，在 HTTP/WS 两种连接下覆盖活跃旧 key、撤销 v3+另一用户 Cookie、HTAB 平台 Bearer 剥除，以及应用 Bearer/Basic 转发。传输层四个入口继续复用同一代理访客结果，不新增判断副本。

现行 Python 0.4.18 的 legacy env 补缺按叶字段判断：`_set_nested` 会在 null 父节上建立 mapping，再填缺失的字段；已经显式给出的 null 叶字段不会被覆盖。Go 保留这一归一化边界；双语言参数化用例分别覆盖 oauth/cookie/verify 的 null 父节与 null 叶字段，不为本次迁移引入更严格的新配置策略。
