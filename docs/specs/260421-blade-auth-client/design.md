# 技术设计：blade-auth-client

## 架构概览

> 2026-04-22 决策变更：D-09 已推翻。局域网信任模型下不再做 audience 校验；共享包只校验 `iss` + 签名 + `exp`，OAuth authorize / code exchange 不再发送 `resource`。

```
┌────────────────────────────────────────────────────────────┐
│                      Casdoor（不变）                         │
│    离线部署，同 host，OIDC provider，JWKS 端点               │
│    三端独立 application + client_id                        │
└────────────────────────────────────────────────────────────┘
           ↑ OIDC authorize/callback
           ↑ JWKS（discovery 自动获取）
           │
┌────────────────────────────────────────────────────────────┐
│                    blade-auth-client (PyPI)                 │
│                                                             │
│  config/          AuthConfig：单一数据类                     │
│  casdoor/         OIDC client（authorize/callback/userinfo） │
│  verifier/        JWKS cache + RS256 校验 + iss / exp 校验   │
│  cookie/          host-only cookie 策略（写/清/读）          │
│  users/           LazyProvisioner 协议                       │
│  fastapi/         current_user / require_auth / auth router  │
│  socketio/        AuthMiddleware（握手鉴权）                 │
│  errors/          所有自定义异常                             │
└────────────────────────────────────────────────────────────┘
           ↑ pip install
   ┌───────┼────────┐
   │       │        │
blade-  blade-os  skill-
agent              registry
（本次）（下一轮）（下一轮）
```

**关键约束**：
- 包**无任何签发能力**（D-01/D-16），只消费 Casdoor token
- 包**不碰数据库**（D-10），用户懒建通过协议注入
- 包**只支持 FastAPI + python-socketio**（D-15）

## 技术栈

- **Python 3.12+**（对齐 blade-agent）
- **UV + Hatchling**（对齐项目约定）
- **httpx**：HTTP client（Casdoor 调用、JWKS 拉取）
- **PyJWT + cryptography**：RS256 校验（验签 only，不签发）
- **pydantic-settings**：`AuthConfig` 数据类
- **fastapi / starlette**：HTTP 集成（extras: `blade-auth-client[fastapi]`）
- **python-socketio**：Socket.IO 集成（extras: `blade-auth-client[socketio]`）
- **pytest + pytest-asyncio + respx**：单测（respx 打桩 Casdoor HTTP）

依赖分层：核心 verifier / cookie / config 不依赖 FastAPI，保持能被最小化使用。

## 模块职责

### 1. `config/`
`AuthConfig` 数据类，字段：
- `casdoor_endpoint`、`casdoor_client_id`、`casdoor_client_secret`、`casdoor_organization`、`casdoor_application`
- `cookie_name`（默认 `blade_session`，D-08）、`cookie_secure`、`cookie_same_site`
- `jwks_cache_ttl_seconds`（默认 300，D-14）
- `allowed_redirect_origins`（OAuth `redirect_uri` 白名单，继承 blade-agent 现状）
- `callback_base_url`（后端自身 callback URL，用于构造 redirect_uri）

从 env 载入，不处理 env 命名；由消费方决定前缀（blade-agent 用 `BLADE_AUTH_*`）。

### 2. `casdoor/`
- `OidcClient`：封装 Casdoor 的 `/login/oauth/authorize`、`/api/login/oauth/access_token`、OIDC `userinfo`（和三端现状一致：`oauth/consumer/routes.py:253`、`skill_registry/auth/routes.py:209`、`casdoor_adapter.py:93`）
- 所有 HTTP 通过 httpx（异步），超时/重试统一
- **Casdoor error-on-200 专项**：Casdoor 在失败时也返回 HTTP 200 带 `status=error`，需特殊识别（`blade-os 915680a` 的历史教训）
- OIDC discovery：先拉 `/.well-known/openid-configuration`，从中读 `issuer`、`jwks_uri`、`token_endpoint`、`userinfo_endpoint`、`authorization_endpoint`（不硬编码路径）

### 3. `verifier/`
- `TokenVerifier.verify(token) -> Claims`：
  1. 从 JWKS cache 取公钥（miss 则 discovery → 拉 jwks_uri → 缓存 300s）
  2. PyJWT 解签 RS256
  3. 校验 `iss` **必须等于 discovery 返回的 `issuer`**（不硬比 `casdoor_endpoint`；对齐 `skill_registry/auth/deps.py:129` 的做法，规避配置 URL 与实际 issuer 不完全一致的坑）
  4. 校验 `exp`（jwt 库自动）
  5. **签名算法白名单只含 RS256**：防御"算法降级"（HS256 用公钥当 secret 验证的经典漏洞）；旧 HS256 token 会在签名阶段自然失败 → 上层 cookie 清除路径触发（D-12）
- JWKS 缓存失败策略：先返回旧缓存 + 告警 log；无缓存才抛错
- 不做 audience 校验，也不暴露相关配置开关

### 4. `cookie/`
- `write_session_cookie(response, token, config)`：cookie 名 `blade_token`（D-08，保留原名）、HttpOnly、SameSite=Lax、Path=/、无 Domain（D-07），secure 按 config
- `clear_session_cookie(response, config)`：属性必须与写入完全一致（浏览器 quirk）
- `read_session_token(request) -> Optional[str]`：cookie 读取
- **老 HS256 token 自然清除**：verifier 对老 HS256 token 会签名失败，FastAPI 依赖捕获 `InvalidTokenError` 时调 `clear_session_cookie` + 返回 401 未登录（D-12 的实现方式）

### 5. `users/`
- `LazyProvisioner` 协议（Protocol）：`async ensure_user(claims: CasdoorClaims) -> UserT`
- `CasdoorClaims` 数据类：`sub / email / preferred_username / name / picture`
- 包不实现 provisioner，消费方按协议注入

### 6. `fastapi/`
- `make_current_user_dep(config, verifier, provisioner) -> Callable`：工厂返回 `Depends(...)`
  - 提取 token 顺序：`Authorization: Bearer` → cookie
  - 无 token：返回 None（供可选路由用）
- `make_require_auth_dep(...)`：无 user 抛 401
- `create_auth_router(config, verifier, provisioner, oidc_client) -> APIRouter`：
  - `GET /login?next=<url>`：
    - 生成 state、把 `next` 和 state 绑定存到短期 session store（内存字典 + TTL 即可，单进程场景够用）
    - `next` 必须通过 `allowed_redirect_origins` 白名单校验（沿用 blade-agent `oauth/consumer/routes.py:54` 的防 open redirect 逻辑）
    - 302 到 Casdoor authorize（带 `state`、`scope=openid profile email`）
  - `GET /callback?code=&state=`：校验 state → 换 token → verifier 校验 → ensure_user → 写 cookie → 302 到 state 绑定的 `next`
  - `POST /logout`：清 cookie + 302 到 Casdoor SSO logout（由 consumer 决定最终跳转页）
  - `GET /providers`：返回简化结构 `{providers: [{name: "casdoor", authorize_url: "/api/auth/login"}], password_enabled: false}` — 保留此路由是为了前端 `/api/auth/oauth/providers` 调用（`web/packages/core/src/api/auth.ts:16`）不必大改
  - `GET /me`：返回**扁平结构** `{id, username, avatar_url, token, auth_type: "casdoor"}`（对齐前端现状 `auth-store.ts:141`；`id` 是 `LazyProvisioner` 返回的本地 user id，`token` 是当前 Casdoor access_token 供 socket.auth 使用）

### 7. `socketio/`
- `make_auth_middleware(verifier, provisioner)`：返回 python-socketio connect handler
- Token 提取顺序（对齐 `blade-agent/server/socketio_handlers.py:81` 现状）：
  1. `auth.token`（前端主动塞）
  2. 握手 `environ['HTTP_COOKIE']` 里的 `blade_token` cookie（fallback）
- verify → ensure_user → 绑定到 socket session

### 8. `errors/`
- `InvalidAudienceError`、`ExpiredTokenError`、`JwksUnavailableError`、`CasdoorError`、`UserProvisionError`
- 集成模块把这些映射到 HTTP 401 / 500；`InvalidAudienceError` 仅为兼容保留，不再抛出

## 数据流

### 登录流程
```
前端点击"登录" → GET /api/auth/login
    ↓
blade-auth-client: 构造 authorize URL
    ↓
302 → Casdoor 授权页
    ↓ 用户通过飞书/密码登录
302 → GET /api/auth/callback?code=xxx
    ↓
blade-auth-client:
    1. 用 code 换 access_token（调 Casdoor）
    2. verifier 验 token（iss + 签名 + exp）
    3. provisioner.ensure_user(claims)
    4. 写 blade_session cookie（host-only）
    5. 302 → 前端页面
```

### 验证请求流程
```
请求带 cookie blade_session=<casdoor_token>
    ↓
FastAPI Depends(current_user)
    ↓
cookie.read_session_token → verifier.verify → provisioner.ensure_user
    ↓
请求上下文注入 user
```

### SSO 流程（任一登录、其他无感）
```
blade-agent 登录 → 写 blade_session cookie（host-only，无 Domain）
    ↓
用户打开 skill-registry（同 host，不同 port）
    ↓
浏览器带 blade_session cookie（host-only 不区分 port）
    ↓
skill-registry 用同一个 blade-auth-client 验证 token → 直接登录
```

### Socket.IO 握手
```
前端连接时 .auth = { token: <从 /api/auth/me 取得的 casdoor_token> }
    ↓
后端 sio.on('connect') 装配了 AuthMiddleware
    ↓
verifier.verify → ensure_user → 绑定到 socket session
```

## 三端接入映射

### blade-agent
| 原实现 | 替换为 |
|---|---|
| `server/auth.py` HS256 签发/验证块（~500 行）| **删除** |
| `server/auth.py` JWKS/Casdoor 验证块（~350 行）| **删除**，改调 `blade_auth_client.verifier` |
| `server/auth_cookies.py`（31 行）| **删除**，改调 `blade_auth_client.cookie` |
| `server/deps.py`（103 行）| 简化为一行 `current_user = make_current_user_dep(...)` |
| `server/routes/auth.py`（113 行）| 替换为 `app.include_router(create_auth_router(...))`；`/me` 由共享包提供扁平结构直接兼容 |
| `server/oauth/consumer/routes.py`（349 行）| **大部分删除**；redirect_uri 白名单通过 `allowed_redirect_origins` 配置传给共享包；剩余 blade-agent 特有的 OAuth 业务路由保留 |
| `server/socketio_handlers.py` 握手部分 | 改调 `blade_auth_client.socketio.make_auth_middleware`（保留 cookie fallback） |
| 本地密码登录相关代码（D-02）| **全删**（前后端） |

**blade-agent 新增**：`server/auth_setup.py`（~50 行）集中装配；实现 `LazyProvisioner` 对接本地 users 表。

**预期行数**：~1500 行 → **~200 行胶水**

### skill_registry
| 原实现 | 替换为 |
|---|---|
| `skill_registry/auth/jwt.py`（HS256 本地签发/验签，31 行）| **删除** |
| `skill_registry/auth/deps.py`（342 行，含 HS256 + Casdoor fallback）| 替换为共享包 `make_current_user_dep` |
| `skill_registry/auth/routes.py` OAuth callback + 本地 JWT 签发 | 替换为 `create_auth_router` |
| `skill_registry/auth/db.py` 用户懒建（140 行相关块）| 保留 DB 访问层，包装成 `LazyProvisioner` 协议 |
| `skill_registry/auth/providers.py` | 保留（作为 Casdoor endpoint 配置），或删除改用共享包的 config |
| `skill_registry/config.py` `oidc_allowed_audiences` + `oidc_resource_audience` | 删除；共享包不再需要 audience 相关配置 |

**预期行数**：1314 行 → **~200 行胶水**

### blade-os
| 原实现 | 替换为 |
|---|---|
| `backend/app/services/blade_token_service.py`（91 行，HS256 签发/验证）| **删除** |
| `backend/app/api/v1/oauth.py`（203 行，OAuth callback + 签发）| 替换为 `create_auth_router` |
| `backend/app/api/v1/auth.py`（245 行，含 `_hydrate_session_from_blade_token`）| 替换为共享包 `current_user` 依赖；`_hydrate_session_from_blade_token` 全删（旧 HS256 路径不再存在，cookie 里现在直接是 Casdoor token） |
| `backend/app/services/auth_service.py` 本地密码登录（44 行相关块）| **全删**（D-02） |
| `backend/app/services/casdoor_adapter.py`（93 行）| 保留 refresh_token 持久化能力（如果业务需要），但不再参与 session 链路 |

**预期行数**：1460 行 → **~300 行胶水**（blade-os 还保留 refresh_token 持久化、OAuth 绑定等业务逻辑）

**全量预期**：三端合计 ~4300 行 → **~700 行** + 共享包 600-800 行 = **~1400 行**，达到 PRD 衡量指标（压缩至 1500 行以内）

## 前端适配（blade-agent/web）

- `auth-store.ts`：`/api/auth/me` 返回结构不变（`{user, token}`），**语义改变**（token 现在是 Casdoor token，不再是 HS256）
- `socket.ts`：无需改动（继续从 store 取 token 塞 `socket.auth`）
- `client.ts`：无需改动
- **删除本地密码登录 UI**（D-02）：搜 `password` 登录相关组件，删除对应路由和 API 调用

## PyPI 发布

- 新 repo：`~/code-space/blade-auth-client`（独立 git init，本地仓库，不建 GitHub，用户指示）
- `pyproject.toml`：包名 `blade-auth-client`，version `0.1.0`，build backend `hatchling`
- Extras：
  - 默认（core）：`httpx`、`pyjwt[crypto]`、`pydantic-settings` — 核心验证/cookie 能用
  - `[fastapi]`：`fastapi`、`starlette`
  - `[socketio]`：`python-socketio`
- 发布流程：
  1. `uv build` 生成 wheel + sdist
  2. `uvx twine upload dist/*`（用户本机配好 PyPI token）
  3. 三端的依赖直接写 `blade-auth-client>=0.1.0,<0.2`（不用 path dep）

- **开发期依赖形态**：
  - **不**用本地 editable install + 手动切换。为避免跨 repo/CI 漂移，三端从一开始就依赖 PyPI 包。
  - 先把 v0.1.0（或 v0.0.1 占位）发上 PyPI，然后三端拉分支装 PyPI 包联调。
  - 迭代中如需改包，bump 版本号（0.1.1 / 0.1.2）重新发布，三端 `uv sync --upgrade blade-auth-client`。
  - 首次发布时用较小版本号如 `0.0.1`，迭代稳定后发 `0.1.0` 作为"可用版本"。

## 跨 repo 工作流

1. **~/code-space/blade-auth-client**：独立 git init；每次发 PyPI 前打 git tag（`v0.0.1` 等）
2. 三端各自拉 feature 分支做适配：
   - `~/code-space/blade-agent/.claude/worktrees/jolly-nibbling-pinwheel/`（当前，已是 worktree）
   - 新开 worktree：`blade-os` 和 `skill_registry` 用 `git worktree add` 开分支（用户规则：改别的项目必须 worktree，禁止切分支）
3. 三端独立 PR，三份 PR 全部 approve 后**同步合并**（建议人工协调，不做 auto-merge）
4. `docs/specs/260421-blade-auth-client/` 只放在 blade-agent 下（单一来源），其他两端 PR 描述里引用

## 配置映射（blade-agent `.env` 新增/变更）

新增：
- `BLADE_AUTH_CASDOOR_ENDPOINT`
- `BLADE_AUTH_CASDOOR_CLIENT_ID`
- `BLADE_AUTH_CASDOOR_CLIENT_SECRET`
- `BLADE_AUTH_CASDOOR_ORGANIZATION`
- `BLADE_AUTH_CASDOOR_APPLICATION`
- `BLADE_AUTH_CALLBACK_BASE_URL`
- `BLADE_AUTH_ALLOWED_REDIRECT_ORIGINS`
- `BLADE_AUTH_COOKIE_SECURE`（bool，生产为 true）

删除：
- 所有 `BLADE_JWT_SECRET` / HS256 签发相关 env
- 所有本地密码登录相关 env（若存在）

## 测试策略

### blade-auth-client 单测（阻塞 PyPI 发布）
- `config`：env 解析边界
- `verifier`：
  - 合法 token 通过
  - 过期 token 拒绝
  - iss 不匹配拒绝
  - JWKS cache hit / miss / fallback 到旧缓存
- `cookie`：写入属性断言（无 Domain、HttpOnly、Lax）、清除属性一致
- `casdoor`：respx mock HTTP，验证 error-on-200 处理
- `fastapi`：集成测试走完 login → callback → me → logout
- `socketio`：握手 token 有效/无效/缺失

### blade-agent 集成测试
- 现有认证测试必须全部通过（替换为新实现后）
- 新增：cookie 名从 `blade_token` 切到 `blade_session` 的兼容行为（D-12：旧 cookie 被清除）

### 端到端手工清单
1. Casdoor 登录 blade-agent → 打开 skill_registry（同 host）无感登录
2. blade-agent socket.io 连接成功，能收到事件
3. 登出 → cookie 清空 → 刷新页面 → 未登录
4. 模拟 Casdoor 短时不可达：刷新页面能用（JWKS 缓存），过 5 分钟后首次新用户登录失败（预期行为）

## 安全考虑

- Cookie HttpOnly 防 XSS 读取；前端走 `/api/auth/me` 获取 token 供 socket 使用（与现状一致）
- JWKS 缓存降级策略不包括"无缓存接受未验证 token"（D-8-5 明确拒绝）
- Casdoor client_secret 通过 env 注入，不进 git
- 不引入新的共享 secret（Y 方案的天然优势）
- 旧 `blade_token` cookie 主动清除（D-12），避免历史 cookie 被其他路径误验

## 风险与应对

| 风险 | 应对 |
|---|---|
| PyPI 包名被抢 | 已验证 `blade-auth-client` 可用 |
| Casdoor application 配置错漏 | 需求 10 给出完整 checklist，阶段 3 在包 repo 提供 `casdoor-setup.md` + `init_data.json` 示例 |
| 删除本地密码登录后 Casdoor 故障导致无法登录 | 部署时必须先验证 Casdoor 侧 provider-lark 或密码登录可用（D-17）；建议运维 checklist |
| blade-agent 的前端删密码登录 UI 影响其他功能 | Codex 编码时先 grep 所有 password 登录引用，整理清单后删 |
| Casdoor access_token 过大超 cookie 4KB | v0.1 不处理；若实际超限，后续考虑存 Redis + 传 session id |
| blade-agent 现有测试用 HS256 fake token | 替换为用 RSA 生成 test keypair 模拟 Casdoor JWKS |
