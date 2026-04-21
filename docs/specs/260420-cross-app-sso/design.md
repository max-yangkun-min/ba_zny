# 设计：跨 app 单点登录（Cookie 共享方案）

## 架构总览

```
         ┌────────────── 浏览器 ──────────────┐
         │  192.168.120.97 host-only cookie   │
         │  blade_token=<HS256 JWT>           │
         └────┬───────────────┬────────────┬──┘
              │               │            │
              ▼               ▼            ▼
     skill_registry      blade-agent     casdoor
      (:8010)             (:8020)        (:8000)
      - /api/me            - /api/me
        Bearer→cookie       Bearer→cookie
      - callback 时         - callback 时
        Set-Cookie          Set-Cookie
```

- 三个后端共享同一个 `jwt_secret`（HS256）→ 互相能验签对方发的 token
- Cookie 不设 Domain 属性，浏览器按 host-only 规则，自动跨 port 带上
- 前端启动先问 `/api/me` → 有 cookie 就跳过登录页

## 变更文件清单

### 仓库 1: `box-configs`（配置中心）

| 文件 | 改动 |
|---|---|
| `config/config.yaml.example` | 顶层加 `shared.jwt_secret: REPLACE_ME_...` 字段，删除 `blade_agent.jwt_secret`、`skill_registry.jwt_secret`；加注释说明两个 app 必须共享 |
| `config/config.yaml` | 用户的本地副本同步修改（由 bootstrap.sh 引导） |
| `config/env-templates/blade-agent.env.j2` | `JWT_SECRET={{ shared.jwt_secret }}` |
| `config/env-templates/skill-registry.env.j2` | `SKILL_REGISTRY_JWT_SECRET={{ shared.jwt_secret }}` |
| `scripts/render.py` | 支持 `shared` 顶层节；校验 `shared.jwt_secret` 非空且 ≥32 字符 |
| `scripts/smoke_test.py` | 新增两个断言：登录 skill_registry 拿到的 cookie 能被 blade-agent 识别；反向亦然 |

### 仓库 2: `~/code-space/skill_registry`（新开 worktree `sso-cookie`）

后端：
| 文件 | 改动 |
|---|---|
| `skill_registry/auth/routes.py` | OAuth callback (≈ L198) 成功后，`RedirectResponse` 上 `set_cookie("blade_token", jwt, httponly=True, samesite="lax", path="/")`；密码登录路由同样处理；登出路由 `delete_cookie("blade_token")` |
| `skill_registry/auth/deps.py` | `get_current_user` 依赖：先读 Bearer → 读取 `request.cookies.get("blade_token")` fallback；工具函数 `_extract_token(request)` 统一抽出 |
| `skill_registry/config.py` | 无需改动（env 依然是 `SKILL_REGISTRY_JWT_SECRET`） |

前端：
| 文件 | 改动 |
|---|---|
| `web/src/AuthContext.tsx` | 新增"启动预检"：`useEffect` 初次渲染调 `GET /api/me` with `credentials: "include"`；200 → 只填充内存 user state，**不把 token 写回 localStorage**（cookie-hydrated 会话随 cookie 生命周期，跨 app 登出才能生效）；401 → 正常显示登录页 |
| `web/src/api/http.ts` | axios 全局 `withCredentials: true`；Bearer 已有的 interceptor 不动 |
| `web/src/pages/OAuthCallbackPage.tsx` | query 里的 `?token=` 继续存 localStorage（兼容），无需其他改动（cookie 由后端 set） |

### 仓库 3: `~/code-space/blade-agent`（新开 worktree `sso-cookie`）

后端：
| 文件 | 改动 |
|---|---|
| `server/src/blade_agent/server/oauth/consumer/routes.py` | callback（≈ L284-293）在 `RedirectResponse` 上 `set_cookie("blade_token", jwt, httponly=True, samesite="lax", path="/")` |
| `server/src/blade_agent/server/routes/auth.py` | 密码登录成功后（≈ L46-62）同样 set_cookie；logout 路由 delete_cookie |
| `server/src/blade_agent/server/deps.py` | `get_current_user`（≈ L59-81）：Bearer → cookie fallback；与 skill_registry 对称 |

前端：
| 文件 | 改动 |
|---|---|
| `web/packages/core/src/stores/auth-store.ts` | 新增 `hydrateFromCookie()`：调 `/api/me` with credentials；成功只更新内存 user state，**不持久化到 localStorage**。OAuth callback / 密码登录等主动登录链路保留 localStorage 持久化 |
| `web/apps/web/src/App.tsx` | mount 时先 `await hydrateFromCookie()`；期间渲染 loading |
| `web/packages/core/src/api/client.ts` | axios `withCredentials: true` |

## auth 兼容矩阵

| 请求来源 | Bearer header | blade_token cookie | 结果 |
|---|---|---|---|
| 前端首次访问（localStorage 有 token） | 有 | 有/无 | ✅ Bearer 优先 |
| 前端首次访问（localStorage 空，cookie 存在） | 无 | 有 | ✅ cookie fallback |
| 首次登录（既无 localStorage 也无 cookie） | 无 | 无 | 401 → 登录页 |
| Postman / curl | 有 / 无 | 无 | Bearer 行为不变 |

## S2S 链路不受影响

- blade-agent 后端调 skill_registry 的 `_build_registry_auth_headers` 继续透传 Bearer（从 `request.headers.get("authorization")` 或前端提交过来的 header 取）
- cookie 方案增加的只是"浏览器到后端"这一环；后端到后端继续用 Bearer，不依赖 cookie

## Casdoor 配置

保留现有 redirect URIs（三条 IP + port）。callback URL 不变，只是 callback 处理时额外写 cookie。无需改 Casdoor。
同信任域内的 `blade-agent` / `skill_registry` 共享同一 Casdoor tenant、`client_id` 与用户池；Casdoor access token 只校验签名与标准时间/签发者/主体声明，不再依赖 `aud` 做服务间隔离。

## 升级 / 回滚

- 升级：box-configs 的 `shared.jwt_secret` 首次渲染后，两个 app 的已签发 token 在对方那里也能验签。已在 localStorage 里的老 token 如果是用旧 secret 签的，第一次请求会 401 → 前端自动走 OAuth 流程重新登录
- 回滚：三处改动都加在现有分支上；revert commit 即可，localStorage Bearer 链路从未被破坏

## 风险

- **CSRF**：新增 cookie 鉴权路径 + SameSite=Lax 基础防御。但若后续有跨站表单提交，需要加 CSRF token。本轮内网部署、两个 app 都在同 site（同 IP），风险低
- **JWT secret 泄露影响面扩大**：三个 app 共用，一处泄露全盘受影响。接受，后续可换成 Casdoor id_token + JWKS 分布式验签
- **浏览器隐私模式 / 第三方 cookie 拦截**：当前方案都是一等 cookie（first-party），不受第三方 cookie 策略影响
