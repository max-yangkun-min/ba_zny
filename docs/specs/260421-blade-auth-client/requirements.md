# 需求文档：blade-auth-client 共享认证包

## 简介

blade-agent、blade-os、skill_registry 三个项目各自维护了一套"Casdoor token 消费 + 跨 app session 维护"的代码，累计 ~4000 行，最近 6 周在 audience 校验、cookie 协议、`blade_token` claim 等点上反复修复。本需求抽出一个共享 Python 包 `blade-auth-client`（发公有 PyPI），把这些重复实现收敛到单一权威来源。

**本轮 /dev 范围**：

1. 新建独立 repo `blade-auth-client`，v0.1 发公有 PyPI
2. **三端同步接入**共享包（blade-agent / skill_registry / blade-os），各自拉分支适配 + 测试 + 三端 PR 通过后同步合并
3. 理由：Codex 核实后确认 skill_registry 现状的 `/api/auth/me` 只认 HS256，blade-os 只验 HS256 blade_token，若本轮只改 blade-agent 则 SSO 硬需求直接破产

**核心架构选择**：方案 Y — 三端共享 host-only cookie，内容是 Casdoor 签的 RS256 access_token，各自用 JWKS 验证。**不引入任何 HS256 自签发层**。

## 决策变更（2026-04-22）

- D-09 已推翻：离线局域网 + 几十可信开发者的威胁模型下，不再做 audience 校验。
- 新决策：verifier 只校验 `iss` + 签名 + `exp`；OAuth authorize / code exchange 不再发送 `resource`。

## 关键决策（编号以供 Codex 审查追溯）

| ID | 决策 | 理由 |
|---|---|---|
| **D-01** | 采用方案 Y：共享 Casdoor access_token cookie，三端都用 JWKS 直验 | 删掉本地密码登录后，自签 HS256 `blade_token` 不再提供额外能力；方案 Y 消除整层签发，语义最干净 |
| **D-02** | 删除 blade-agent 的本地用户名+密码登录路径 | 三端统一只走 Casdoor；这是 D-01 成立的前提 |
| **D-03** | 部署拓扑必须是"三端同 host 不同 port" | 共享 cookie 依赖 host-only 作用域；已是现状（`render_casdoor_bootstrap.py:90`、`apps.yaml:59`） |
| **D-04** | 包发布渠道：公有 PyPI | 用户决策；运维最简，代码无敏感信息 |
| **D-05** | 包仓库：独立新 repo `blade-auth-client` | 与三个消费方解耦；独立版本/发布/CI |
| **D-06** | 不实现 refresh_token 机制 | Casdoor 当前 access_token TTL 7 天（`init_data.json:512`），refresh_token 默认未启用；过期后走 OAuth redirect，浏览器侧 Casdoor 会话在即无感 |
| **D-07** | Cookie 策略：host-only（不设 Domain）、HttpOnly、SameSite=Lax、Path=/ | 与现状一致（`blade_token_service.py:68`、`auth_cookies.py:13`、`skill_registry routes.py:102`）；secure 按环境决定 |
| **D-08** | Cookie 名保留 `blade_token` 不变 | 三端同步迁移，保持名称稳定；仅"内容"从 HS256 JWT 换成 Casdoor RS256 access_token；verifier 按签名算法区分，老格式遇到直接清除（D-12） |
| **D-09** | 已推翻：不再引入共享 `resource audience`，也不做 `aud` 校验；verifier 仅校验 `iss` + 签名 + `exp` | 离线局域网 + 几十可信开发者场景下，`aud` 不构成有效防线，只增加配置与联调复杂度 |
| **D-10** | 本地用户懒建通过 `LazyProvisioner` 协议注入 | 包不持有具体 DB 实现；各 app 实现协议，把 Casdoor sub/email/name/picture 映射到本地 `users.id` |
| **D-11** | Socket.IO 握手：前端通过 `/api/auth/me` 拿到 Casdoor access_token，塞进 `socket.auth`；后端握手中间件用 JWKS 验证 | 复用现有前端路径（`auth-store.ts:85`、`socket.ts:246`），仅把 token 从 HS256 换成 Casdoor RS256 |
| **D-12** | 不兼容旧 `blade_token` cookie | 项目未发布，内网用户，CLAUDE.md 明确不考虑向后兼容；旧 cookie 遇到直接清除并重定向登录 |
| **D-13** | 本轮 /dev 三端同步改（blade-agent + blade-os + skill_registry） | Codex 核实：不改 skill_registry 和 blade-os，SSO 硬需求破产；三端各自拉分支/测试/PR，通过后同步合并 |
| **D-14** | JWKS 缓存 TTL：300s（沿用现状） | 与 `blade-agent/server/auth.py:60`、`skill_registry/config.py:70` 一致 |
| **D-15** | 包提供 FastAPI 和 Socket.IO 集成模块；不提供其他框架（Django/Flask）支持 | 三端都用 FastAPI，YAGNI |
| **D-16** | 签发能力不在包中实现（不提供 HS256/RS256 signer） | D-01 的直接推论；包只消费 Casdoor token，不签发任何 token |
| **D-17** | Casdoor 侧必须配置好外部 provider（如飞书）或保留 Casdoor 自身密码登录 | 删除 app 本地密码登录（D-02）后，用户在 Casdoor 侧登录路径不能是空 |
| **D-18** | Casdoor Application `tokenFormat` 必须是 `JWT-Standard`，`tokenFields` 保持为空 | 代码消费的是标准 OIDC claims，不依赖自定义字段；已是现状 |
| **D-19** | 三端共用同一个 Casdoor organization（`blade-hq`） | 跨 app 用户统一前提；已是现状 |
| **D-20** | OIDC scopes 必须包含 `openid profile email` | 用于拿到 sub/email/preferred_username 等必需 claims |

## 需求

### 需求 1 — 共享包基础能力

**用户故事：** 作为后端开发者，我想要一个统一的 `blade-auth-client` Python 包，以便在任何新的 Blade 生态项目中用几十行代码接入 Casdoor 认证，而不是复制粘贴几百行样板。

#### 验收标准

1. 当 `pip install blade-auth-client` 成功后，开发者应该能够 `from blade_auth_client import ...` 导入所有对外 API
2. 当开发者调用 `blade_auth_client.casdoor.OidcClient(config)` 时，应该能发起 authorize 跳转并处理 callback
3. 当开发者调用 `blade_auth_client.verifier.verify_token(token)` 时，应该返回经过 JWKS 验证、issuer 校验、过期校验的 claims
4. 当首次调用 verifier 时，包应该自动拉取 JWKS 并缓存 300 秒
5. 当 JWKS 拉取失败时，包应该使用上次缓存并记录告警日志；若无缓存则抛出明确错误
6. 包 v0.1 应发布到公有 PyPI，包名 `blade-auth-client`
7. 包应包含完整单测，覆盖 JWKS / issuer / cookie / callback / socket 握手的所有边界
8. 包必须**不包含** HS256/RS256 签发能力（D-16）

### 需求 2 — Cookie 协议统一

**用户故事：** 作为部署运维，我想要三端的认证 cookie 行为完全一致，以便"任一 app 登录，其他 app 无感直接可用"的 SSO 体验在所有浏览器场景下都可靠。

#### 验收标准

1. 当任一 app 签发 cookie 时，应该使用统一的 cookie 名 `blade_session`（D-08）
2. 当任一 app 写 cookie 时，应该不设置 `Domain` 属性（host-only），设置 `HttpOnly=true`、`SameSite=Lax`、`Path=/`（D-07）
3. 当运行环境 `secure` 配置为 true 时，应该设置 `Secure=true`
4. 当任一 app 清除 cookie 时，应该使用与写入完全相同的属性集合（避免浏览器视为不同 cookie）
5. 当用户在 blade-agent 登录成功后打开 blade-os 或 skill_registry（同 host）时，应该无需重新点击登录按钮即可被识别为已登录用户（SSO 硬需求）
6. 当 cookie 名为旧 `blade_token` 的 cookie 出现在请求中时，应该被忽略并清除（D-12）

### 需求 3 — audience 校验策略统一（作废）

**作废说明：** 2026-04-22 起不再维护 audience 校验策略。当前局域网信任模型下，统一执行 `aud` 校验没有实际收益，统一删除更简洁。

#### 当前替代约束

1. verifier 只校验 `iss` + 签名 + `exp`
2. 共享包与消费方都不再配置 `shared_audience`
3. OAuth authorize / code exchange 不再携带 `resource`

### 需求 4 — 本地用户懒建

**用户故事：** 作为应用开发者，我想要一个清晰的协议接口把 Casdoor 用户映射到本地数据库用户，以便每个 app 保留自己的业务用户表，但共享同样的 Casdoor → 本地映射逻辑骨架。

#### 验收标准

1. 共享包应该定义 `LazyProvisioner` 协议（Protocol），接受 Casdoor claims（sub/email/preferred_username/picture），返回本地 user 对象（D-10）
2. 当 verifier 验证成功后，应该调用注入的 `LazyProvisioner.ensure_user(claims)` 并把返回的本地 user 附加到请求上下文
3. 当 Casdoor sub 首次出现时，`ensure_user` 应该创建本地用户；再次出现时应该幂等返回已有用户
4. 当 Casdoor 用户的 email 或 name 在后续登录中变化时，本地用户表应该被更新（具体字段由消费方实现决定）
5. 共享包**不应**硬编码任何数据库实现（不 import SQLAlchemy/DB client）

### 需求 5 — FastAPI 集成

**用户故事：** 作为 FastAPI 开发者，我想要用 `Depends(current_user)` 一行代码把认证接到任何路由上，不必自己写 token 提取逻辑。

#### 验收标准

1. 共享包应该提供 `fastapi.current_user` 依赖：从 `Authorization: Bearer` 优先、cookie `blade_session` fallback 提取 token，验证后返回本地 user（D-15）
2. 共享包应该提供 `fastapi.require_auth` 依赖：未认证时抛出 401
3. 共享包应该提供 FastAPI 路由工厂：`create_auth_router()` 返回 `/api/auth/login`、`/api/auth/callback`、`/api/auth/logout`、`/api/auth/me` 四个路由
4. 当 `/api/auth/me` 被调用时，应该返回当前 Casdoor access_token（供前端塞进 `socket.auth`，D-11）
5. 消费方 app 接入 `create_auth_router()` 后，应该不需要自己实现任何 OAuth 处理逻辑

### 需求 6 — Socket.IO 握手

**用户故事：** 作为实时应用开发者，我想要 Socket.IO 连接能自动用 HTTP 登录态认证，不必重新写一套 token 交换逻辑。

#### 验收标准

1. 共享包应该提供 `socketio.AuthMiddleware`：在连接握手阶段提取 `socket.auth.token`，用 verifier 校验（D-11）
2. 当握手 token 无效时，应该拒绝连接并返回明确错误码
3. 当握手成功时，应该把本地 user 附加到 socket session，后续事件处理器可以直接读取

### 需求 7 — blade-agent 接入

**用户故事：** 作为 blade-agent 维护者，我想要删除现有 ~700 行认证代码并替换为共享包调用，以便未来 bug 只修一次。

#### 验收标准

1. 当 blade-agent 启动时，应该从 `.env` 读取 Casdoor endpoint/client_id/client_secret 等基础配置并初始化共享包
2. 当用户通过 OAuth 登录成功后，blade-agent 应该把 Casdoor access_token 写入 `blade_session` cookie（不是自签 HS256）（D-01）
3. blade-agent 应该删除 `server/auth.py` 中 HS256 签发/验证相关代码（D-16）
4. blade-agent 应该删除本地用户名+密码登录路径（前后端均删，D-02）
5. blade-agent 应该删除 `auth_cookies.py` 中 `blade_token` 相关逻辑
6. blade-agent 的 `socketio_handlers.py` 握手应该切换到共享包的 `AuthMiddleware`
7. blade-agent 前端 `auth-store.ts`、`socket.ts`、`client.ts` 的 token 获取路径应该只做必要适配（D-11 语义不变）
8. blade-agent 前端应该删除本地密码登录 UI（D-02）

### 需求 8 — 部署形态兼容

**用户故事：** 作为产品经理，我想要系统支持两种部署形态（有/无 BladeOS），以便在最小化部署中也能正常工作。

#### 验收标准

1. 当部署形态为"CASDOOR + BladeOS + Blade Agent + Skill Registry"时，blade-agent 应该正常工作并与 blade-os、skill_registry 无感 SSO
2. 当部署形态为"Blade Agent + CASDOOR + Skill Registry"（无 BladeOS）时，blade-agent 应该正常工作并与 skill_registry 无感 SSO
3. blade-agent 应该**不假设** blade-os 存在（启动时无 blade-os 健康检查依赖、无跨进程调用）
4. 当 Casdoor 暂时不可达（JWKS 缓存未过期）时，已登录用户应该继续能用至缓存过期
5. 当 Casdoor 完全不可达且缓存过期时，应该返回明确错误，不应静默接受未验证 token

### 需求 9 — 文档与测试

**用户故事：** 作为未来接入第 4 个项目的开发者，我想要清晰的文档和示例，以便照着做就能接入。

#### 验收标准

1. `blade-auth-client` repo 应该包含 README 说明安装、配置、FastAPI/Socket.IO 接入示例
2. 共享包应该有单测覆盖：JWKS 缓存命中/失效/降级、issuer 校验、cookie 读写、callback 流程、socket 握手
3. blade-agent 的认证相关集成测试应该全部通过
4. 端到端手工验证清单：Casdoor 登录 → 打开 skill_registry 无感登录 → socket.io 连接成功 → 登出清 cookie
5. blade-agent 的认证相关代码行数应该从 ~1500 行压缩到 300 行以内（PRD 衡量指标）

### 需求 10 — Casdoor 前置配置要求

**用户故事：** 作为部署运维，我想要一份明确的 Casdoor 配置检查清单，以便首次部署或迁移时能一次配对，不用反复试错。

#### 验收标准

1. **Application `tokenFormat`** 必须是 `JWT-Standard`（D-18）；`tokenFields` 保持为空数组
2. **必需 OIDC claims**：Casdoor 签发的 token 必须包含 `sub`、`preferred_username` / `name` / `email`（至少一个）；推荐包含 `picture`
3. **access_token TTL**：建议 168 小时（7 天），三端保持一致；代码不强校验具体值
4. **refresh_token grant**：必须在 application 启用（三端已启用）；refresh 本身本阶段不使用（D-06）
5. **三端使用独立 application 和 client_id**；不再额外配置共享 `resource audience`
6. **Authorize 请求不再携带** `resource` 参数；token 的 `aud` 取 Casdoor 默认行为，消费方不校验
7. **Redirect URIs 白名单**：每个 application 的 `redirectUris` 必须包含该 app 后端的 `/api/auth/oauth/casdoor/callback` 完整 URL（含 host 和 port）
8. **OIDC scopes**：authorize 必须传 `openid profile email`（D-20）
9. **Organization**：三端必须属于同一个 Casdoor organization（当前为 `blade-hq`，D-19）
10. **JWKS 端点**：通过 OIDC discovery `/.well-known/openid-configuration` 自动获取，无需额外配置
11. **登录入口**：Casdoor 侧必须至少启用一种登录方式（外部 provider 如飞书、或 Casdoor 自身密码/邮箱登录，D-17）
12. **部署拓扑**：三端必须部署在同一个 host（不同 port 可以，D-03），否则共享 cookie 不生效
13. **必须文档化**：共享包 repo 需提供 `docs/casdoor-setup.md`，包含完整的 Casdoor application 配置截图或 init_data.json 示例

## 非目标

- 不实现 refresh_token（D-06）
- 不实现本地密码登录的保留/兼容（D-02）
- 不在本次接入 blade-os 和 skill_registry（D-13）
- 不提供 Django/Flask 集成（D-15）
- 不实现 RS256 或 HS256 自签发能力（D-16）
- 不引入新的必部署服务（否决"独立 Auth 中心"方案）
- 不改变 Casdoor 的部署形态
