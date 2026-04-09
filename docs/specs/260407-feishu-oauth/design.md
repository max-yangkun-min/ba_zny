# 技术设计 — OAuth 统一身份认证

## 架构概览

在现有认证系统基础上，新增两大模块，使用 **Authlib** 简化 OAuth 流程：

1. **OAuth Consumer 模块** — 基于 Authlib Starlette 集成的可插拔第三方登录框架，首个实现为飞书 OAuth
2. **OAuth Provider 模块** — blade-agent 作为 OAuth 2.0 授权服务器，基于 Authlib 核心 grant 类，供 skill_registry 接入

```mermaid
graph TB
    subgraph "blade-agent 后端"
        AUTH[现有 auth.py<br/>JWT + bcrypt]
        OC[OAuth Consumer<br/>Authlib Starlette Client<br/>/api/auth/oauth/{provider}/*]
        OP[OAuth Provider<br/>Authlib AuthorizationCodeGrant<br/>/api/oauth/*]
        DB[(SQLite<br/>.sessions.db)]
    end

    subgraph "blade-agent 前端"
        LP[LoginPage<br/>密码 + OAuth 按钮]
        CB[OAuthCallbackPage<br/>/auth/callback/:provider]
    end

    subgraph "skill_registry"
        SR_BE[后端<br/>Authlib Starlette Client]
        SR_FE[前端<br/>OAuth 登录页]
        SR_DB[(SQLite<br/>auth.db)]
    end

    subgraph "外部"
        FS[飞书 OAuth Server]
    end

    LP -->|1. 获取授权URL| OC
    OC -->|2. 重定向| FS
    FS -->|3. code 回调| CB
    CB -->|4. code 换 JWT| OC
    OC -->|5. 创建/关联用户| DB

    SR_FE -->|飞书直连| FS
    SR_FE -->|降级| OP
    SR_BE --> SR_DB

    AUTH --> DB
    OP --> DB
```

## 技术栈

| 组件 | blade-agent | skill_registry |
|------|-------------|----------------|
| 后端框架 | FastAPI（现有） | FastAPI（现有） |
| OAuth 库 | **Authlib**（Starlette 集成 + 核心 grant 类） | **Authlib**（Starlette 集成） |
| 路由 | Wouter | React Router v7 |
| 状态管理 | Zustand（现有） | Zustand（新增） |
| 数据库 | SQLite .sessions.db（现有） | SQLite auth.db（新增） |
| Session | Starlette SessionMiddleware（新增，仅 OAuth state 用） | 同左 |

## 一、blade-agent 后端设计

### 1. Authlib OAuth Consumer 架构

新增 `server/src/blade_agent/server/oauth/` 模块，明确区分 consumer 和 provider：

```
server/src/blade_agent/server/oauth/
├── __init__.py              # 导出 oauth 实例
├── models.py                # 共享数据模型（OAuthUserInfo）
├── consumer/                # ← Consumer：blade-agent 接入第三方登录
│   ├── __init__.py
│   ├── providers.py         # Authlib oauth.register() 注册飞书等 provider
│   └── routes.py            # /api/auth/oauth/* 路由
└── provider/                # ← Provider：blade-agent 作为授权服务器
    ├── __init__.py
    ├── server.py            # Authlib AuthorizationServer 适配
    └── routes.py            # /api/oauth/* 路由
```

#### Authlib 初始化与 Provider 注册

```python
# oauth/__init__.py
from authlib.integrations.starlette_client import OAuth

oauth = OAuth()
```

```python
# oauth/providers.py
import os
from .import oauth

def register_providers():
    """根据环境变量自动注册已配置的 OAuth providers"""
    providers = []

    # 飞书
    if os.environ.get("FEISHU_APP_ID") and os.environ.get("FEISHU_APP_SECRET"):
        oauth.register(
            name="feishu",
            client_id=os.environ["FEISHU_APP_ID"],
            client_secret=os.environ["FEISHU_APP_SECRET"],
            authorize_url="https://passport.feishu.cn/suite/passport/oauth/authorize",
            access_token_url="https://passport.feishu.cn/suite/passport/oauth/token",
            userinfo_endpoint="https://passport.feishu.cn/suite/passport/oauth/userinfo",
            client_kwargs={"token_endpoint_auth_method": "client_secret_post"},
        )
        providers.append("feishu")

    return providers

def get_available_providers() -> list[str]:
    """返回已注册的 provider 名称列表"""
    return [name for name in oauth._clients]
```

#### 用户信息标准化

不同 provider 返回的用户信息字段不同，需要统一映射：

```python
# oauth/routes.py
from pydantic import BaseModel

class OAuthUserInfo(BaseModel):
    provider_user_id: str     # provider 侧唯一 ID（飞书为 open_id）
    union_id: str | None      # 跨应用唯一 ID（飞书为 union_id）
    username: str             # 显示名称
    avatar_url: str | None    # 头像 URL

# Provider 特定的 userinfo 映射
USERINFO_MAPPERS = {
    "feishu": lambda info: OAuthUserInfo(
        provider_user_id=info["open_id"],
        union_id=info.get("union_id"),
        username=info["name"],
        avatar_url=info.get("picture") or info.get("avatar_url"),
    ),
}
```

#### OAuth Consumer 路由

> **回调链路设计（Codex Review 修复）：** 采用「provider → 后端 → 前端」单链路，而非「provider → 前端 → 后端」两跳。provider 直接回调后端，后端完成 code 换 token 后 302 重定向到前端并携带 JWT。这确保 Authlib 的 session state 校验在同一浏览器上下文完成，避免 CORS/cookie 问题。

```python
# oauth/consumer/routes.py

router = APIRouter(prefix="/api/auth/oauth", tags=["oauth"])

_registered_providers: list[str] = []  # 由 register_providers() 填充，避免读取 Authlib 私有属性

@router.get("/providers")
def list_providers():
    """返回可用 provider 列表和密码认证开关（无需认证）"""
    return {
        "providers": _registered_providers,
        "password_enabled": not os.environ.get("DISABLE_PASSWORD_AUTH", "").lower() == "true",
    }

@router.get("/{provider}/authorize")
async def authorize(provider: str, request: Request, redirect_uri: str):
    """步骤 1: 前端浏览器导航到此 URL → 后端存 state + redirect_uri 到 session → 302 到飞书"""
    client = oauth.create_client(provider)
    if not client:
        raise HTTPException(404, f"Unknown provider: {provider}")
    # 存储前端回调地址到 session，callback 完成后用于重定向回前端
    request.session["oauth_redirect_uri"] = redirect_uri
    # Authlib 自动生成 state 并存 session，然后 302 到飞书授权页
    # 回调地址指向后端自己（不是前端）
    backend_callback = str(request.url_for("oauth_callback", provider=provider))
    return await client.authorize_redirect(request, backend_callback)

@router.get("/{provider}/callback", name="oauth_callback")
async def callback(provider: str, request: Request):
    """步骤 2: 飞书回调到此 → 后端验证 state、换 token、创建用户 → 302 到前端"""
    client = oauth.create_client(provider)
    try:
        token = await client.authorize_access_token(request)
        userinfo = token.get("userinfo") or await client.userinfo(token=token)
    except Exception as e:
        # 异常分支：用户取消授权、code 过期、state 校验失败等
        redirect_uri = request.session.pop("oauth_redirect_uri", "/")
        return RedirectResponse(f"{redirect_uri}?error={quote(str(e))}")

    oauth_user = USERINFO_MAPPERS[provider](userinfo)
    user_db = get_user_db()
    user = user_db.find_or_create_oauth_user(provider, oauth_user)
    jwt_token = create_token(user)

    # 重定向回前端，JWT 通过 URL query 传递
    redirect_uri = request.session.pop("oauth_redirect_uri", "/")
    return RedirectResponse(f"{redirect_uri}?token={jwt_token}")
```

**完整 OAuth 流程（browser 导航，无 fetch）：**

```
1. 用户点击"飞书登录"
   → window.location.href = "{backendUrl}/api/auth/oauth/feishu/authorize?redirect_uri={frontendUrl}/auth/callback/feishu"
2. 后端 authorize()
   → session 存 state + redirect_uri → 302 到飞书
3. 飞书授权页
   → 用户同意 → 302 到后端 callback
4. 后端 callback()
   → Authlib 验证 state（session cookie）→ 换 token → 创建/关联用户 → 生成 JWT
   → 302 到 "{frontendUrl}/auth/callback/feishu?token=xxx"
5. 前端 OAuthCallbackPage
   → 从 URL 读取 token → 存入 auth store → 跳转主页
```

**关键简化：** 全程浏览器重定向，不涉及 fetch/CORS/credentials。Authlib session cookie 始终在 browser ↔ backend 之间，无跨域问题。

**SessionMiddleware 集成：** 在 `app.py` 中添加：

```python
from starlette.middleware.sessions import SessionMiddleware
app.add_middleware(SessionMiddleware, secret_key=JWT_SECRET, https_only=False, same_site="lax")
# https_only=False: 支持断网局域网 HTTP 环境
# same_site="lax": 允许 OAuth 重定向携带 cookie
```

### 1.1 禁用密码认证（公网部署）

新增环境变量 `DISABLE_PASSWORD_AUTH`：

```env
# 设为 true 时，禁用用户名/密码注册和登录，仅允许 OAuth 登录
# 适用场景：公网部署时仅允许飞书用户登录
DISABLE_PASSWORD_AUTH=false
```

**后端行为：**
- `POST /api/auth/register` → 返回 `403 Forbidden`（密码注册已禁用）
- `POST /api/auth/login` → 返回 `403 Forbidden`（密码登录已禁用）
- OAuth 登录不受影响
- `GET /api/auth/oauth/providers` 新增 `password_enabled` 字段：
  ```json
  {"providers": ["feishu"], "password_enabled": false}
  ```

**前端行为：**
- LoginPage 根据 `password_enabled` 决定是否展示用户名/密码表单
- `password_enabled=false` 时仅展示 OAuth 按钮

### 1.2 断网局域网非 HTTPS 支持

**设计原则：** 全流程不依赖 HTTPS，不依赖外网。在断网环境中：
- 飞书 OAuth 不可用（需要外网），自动从 providers 列表中排除
- blade-agent 密码登录始终可用
- blade-agent OAuth Provider ↔ skill_registry 走局域网 HTTP
- SessionMiddleware cookie 不设 `Secure` 标志（`https_only=False`）
- Authlib OAuth redirect_uri 允许 `http://` scheme

**环境变量控制：**

```env
# 无需额外环境变量，现有机制自动适配：
# - 飞书未配置 → providers 列表不含 feishu
# - OAUTH_CLIENTS 配置的 redirect_uri 使用 http:// 即可
# - SessionMiddleware 默认 https_only=False
```

### 2. 飞书 OAuth 细节

使用飞书标准 OAuth 2.0 端点：

| 步骤 | 端点 | 说明 |
|------|------|------|
| 授权 | `https://passport.feishu.cn/suite/passport/oauth/authorize` | Authlib 自动拼接 URL |
| 换码 | `https://passport.feishu.cn/suite/passport/oauth/token` | Authlib 自动完成 |
| 用户信息 | `https://passport.feishu.cn/suite/passport/oauth/userinfo` | Authlib 自动获取 |

环境变量：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`

**Userinfo 响应映射：**

| 飞书字段 | 本地字段 | 说明 |
|----------|----------|------|
| `open_id` | `provider_user_id` | 单应用内唯一 |
| `union_id` | `union_id` | 跨应用唯一（同企业内） |
| `name` | `username` | 显示名称 |
| `picture` | `avatar_url` | 头像 URL |

### 3. Blade Agent 作为 OAuth Provider

基于 Authlib 核心 grant 类实现，新增路由文件 `server/src/blade_agent/server/routes/oauth_provider.py`：

```
/api/oauth/authorize    — 授权端点（需已登录）
/api/oauth/token        — 令牌端点
/api/oauth/userinfo     — 用户信息端点
```

#### Authlib AuthorizationServer 适配

```python
from authlib.oauth2.rfc6749 import grants
from authlib.oauth2.rfc6749 import AuthorizationServer as BaseAuthorizationServer

class FastAPIAuthorizationServer(BaseAuthorizationServer):
    """Authlib AuthorizationServer 的 FastAPI 适配层"""

    def query_client(self, client_id: str):
        """从环境变量配置中查找 OAuth client"""
        return oauth_client_store.get(client_id)

    def save_token(self, token_data: dict, request):
        """JWT token 无需持久化，跳过"""
        pass

    def generate_token(self, ...):
        """使用 JWT 签发 access_token"""
        return create_provider_token(request.user)

class AuthorizationCodeGrant(grants.AuthorizationCodeGrant):
    def save_authorization_code(self, code, request): ...
    def query_authorization_code(self, code, client): ...
    def delete_authorization_code(self, authorization_code): ...
    def authenticate_user(self, authorization_code): ...

server = FastAPIAuthorizationServer()
server.register_grant(AuthorizationCodeGrant)
```

#### OAuth Client 管理

通过 JSON 格式环境变量配置（Codex Review 修复：扁平字符串格式无法表达多 redirect URI 和含特殊字符的 URI）：

```env
OAUTH_CLIENTS='[{"client_id":"skill_registry","client_secret":"xxx","redirect_uris":["http://localhost:5173/auth/callback/blade-agent","https://skills.example.com/auth/callback/blade-agent"],"name":"Skill Registry"}]'
```

```python
# 解析
import json, os
oauth_clients = json.loads(os.environ.get("OAUTH_CLIENTS", "[]"))
# 结构: list[{client_id, client_secret, redirect_uris: list[str], name}]
```

#### Authorization Code 存储

SQLite 新表：

```sql
CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
    code TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scope TEXT DEFAULT '',
    expires_at TEXT NOT NULL,
    used INTEGER DEFAULT 0
)
```

- Code 有效期 5 分钟，一次性使用
- Access token 使用 JWT，1 小时有效期。**与登录 JWT 隔离**（Codex Review 修复）：
  ```python
  # 登录 JWT（现有）
  {"sub": user_id, "username": "...", "type": "login"}
  
  # Provider access token（新增）
  {"sub": user_id, "type": "provider", "aud": client_id, "exp": 1h}
  ```
  - `/api/oauth/userinfo` 仅接受 `type=provider` 的 token
  - 业务鉴权仅接受 `type=login` 的 token（或无 type 字段，向后兼容）

#### 授权流程

```mermaid
sequenceDiagram
    participant SR as skill_registry
    participant BA as blade-agent
    participant User as 用户浏览器

    SR->>User: 重定向到 BA /api/oauth/authorize
    User->>BA: GET /api/oauth/authorize?client_id=...&redirect_uri=...&state=...
    alt 用户未登录
        BA->>User: 重定向到登录页（带 next 参数）
        User->>BA: 登录完成后重定向回 authorize
    end
    BA->>BA: Authlib 验证 client_id 和 redirect_uri
    BA->>BA: 自动授权（已注册 client 无需用户确认）
    BA->>BA: 生成 authorization code
    BA->>User: 302 重定向到 redirect_uri?code=xxx&state=xxx
    User->>SR: 携带 code 到达回调页面
    SR->>BA: POST /api/oauth/token (code, client_id, client_secret)
    BA->>SR: {access_token, token_type, expires_in}
    SR->>BA: GET /api/oauth/userinfo (Bearer access_token)
    BA->>SR: {id, username, avatar_url, union_id}
```

### 4. 数据库变更

#### users 表扩展

> **安全迁移策略（Codex Review 修复）：** 不做表重建。`password_hash` 保留 `NOT NULL` 约束，OAuth 用户使用空字符串 `""` 作为哨兵值。`verify()` 检测空字符串等同于无密码。这避免了在共享的 `.sessions.db` 上执行破坏性 DDL 操作。

```sql
-- 仅新增字段（幂等，重复执行无副作用）
ALTER TABLE users ADD COLUMN avatar_url TEXT;
-- 如果已存在则忽略（Python 代码中 try/except OperationalError）
```

```python
# OAuth 用户创建时 password_hash 传入空字符串
def create_oauth_user(self, username: str, avatar_url: str | None = None) -> User:
    user_id = uuid.uuid4().hex[:12]
    now = datetime.now(timezone.utc).isoformat()
    self._conn.execute(
        "INSERT INTO users (id, username, password_hash, avatar_url, created_at) VALUES (?, ?, ?, ?, ?)",
        (user_id, username, "", avatar_url, now),  # password_hash = "" 表示 OAuth 用户
    )

# verify() 中检测空密码哈希
def verify(self, username: str, password: str) -> User | None:
    ...
    if not pw_hash:  # "" 或 NULL 均视为 OAuth-only 用户
        return None
```

#### 新增 oauth_accounts 表

```sql
CREATE TABLE IF NOT EXISTS oauth_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    union_id TEXT,
    provider_username TEXT,
    avatar_url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id ON oauth_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_union_id ON oauth_accounts(union_id);
```

#### UserDB 扩展

在现有 `auth.py` 的 `UserDB` 类中新增方法：

```python
class UserDB:
    # 现有方法保持不变

    def find_or_create_oauth_user(self, provider: str, info: OAuthUserInfo) -> User:
        """OAuth 登录核心逻辑（含 Codex Review 补充的 edge cases）"""
        # 1. 按 (provider, provider_user_id) 查找已关联用户
        #    → 有：更新 oauth_accounts 信息 + users.avatar_url → 返回
        # 2. 未找到 → 按 union_id 查找 oauth_accounts 中其他 provider 的关联
        #    → 有：绑定到同一用户（追加 oauth_accounts 记录）→ 返回
        # 3. 仍未找到 → 创建新用户
        #    - 用户名取 provider 昵称
        #    - 用户名冲突时添加 4 位随机后缀（如 "alice_a3f2"）
        #    - password_hash = ""（OAuth-only 用户）
        # 4. 创建 oauth_accounts 关联记录
        # 5. 更新 users.avatar_url
        # 6. 返回 User 对象
        #
        # Edge case 说明：
        # - 不按用户名匹配合并（避免误合并同名不同人）
        # - union_id 为空时跳过步骤 2（非飞书体系的 provider）
        # - 同一 union_id 只关联同一飞书生态内的 provider，避免跨体系误合并

    def create_oauth_user(self, username: str, avatar_url: str | None = None) -> User:
        """创建 OAuth 用户（password_hash 为 NULL）"""

    def link_oauth(self, user_id: str, provider: str, info: OAuthUserInfo) -> None:
        """关联 OAuth 账号到本地用户"""

    def update_avatar(self, user_id: str, avatar_url: str) -> None:
        """更新用户头像"""

    def ensure_unique_username(self, base_name: str) -> str:
        """确保用户名唯一，冲突时添加随机后缀"""
```

#### User 模型扩展

```python
class User(BaseModel):
    id: str
    username: str
    avatar_url: str | None = None  # 新增
    created_at: datetime
```

#### 密码登录兼容性

`UserDB.verify()` 需要处理 `password_hash` 为空的情况（OAuth 用户不可密码登录）：

```python
def verify(self, username: str, password: str) -> User | None:
    row = self._conn.execute(...).fetchone()
    if not row:
        return None
    uid, uname, pw_hash, avatar, created = row
    if not pw_hash:  # OAuth-only 用户
        return None
    if not bcrypt.checkpw(password.encode(), pw_hash.encode()):
        return None
    return User(...)
```

### 5. API 响应格式统一扩展

所有认证相关接口统一返回 `avatar_url`：

```json
// POST /api/auth/login, /api/auth/register
{
  "token": "jwt...",
  "user": { "id": "abc123", "username": "alice", "avatar_url": "https://..." }
}

// GET /api/auth/me
{ "id": "abc123", "username": "alice", "avatar_url": "https://..." }

// GET /api/auth/oauth/{provider}/callback（Authlib 回调后）
{
  "token": "jwt...",
  "user": { "id": "abc123", "username": "alice", "avatar_url": "https://..." }
}
```

## 二、blade-agent 前端设计

### 1. 路由变更

```tsx
// App.tsx — 新增 OAuth 回调路由（在 MainApp 外部，回调时用户尚未认证）
<Route path="/auth/callback/:provider" component={OAuthCallbackPage} />
```

### 2. LoginPage 改造

```
┌──────────────────────────────┐
│          登录 Blade           │
│                              │  ← password_enabled=true 时显示
│  用户名: [______________]    │     password_enabled=false 时隐藏整个表单
│  密码:   [______________]    │
│         [ 登录 ]             │
│  没有账号？去注册             │
│                              │
│  ─── 或 ───                  │
│                              │
│  [ 🔗 飞书登录 ]             │  ← 动态渲染，仅已配置的 provider
│                              │
│  ▸ 服务器配置                │
└──────────────────────────────┘
```

**实现要点：**
- 页面加载时调用 `GET /api/auth/oauth/providers` 获取 `{ providers, password_enabled }`
- `password_enabled=false` 时隐藏用户名/密码表单，仅展示 OAuth 按钮
- 根据 `providers` 列表动态渲染 OAuth 按钮
- 点击 OAuth 按钮 → `window.location.href` 重定向到 `GET /api/auth/oauth/{provider}/authorize?redirect_uri={callbackUrl}`
  - Authlib 后端自动重定向到飞书授权页面

### 3. OAuthCallbackPage 组件

新增 `web/apps/web/src/pages/OAuthCallbackPage.tsx`：

```tsx
// /auth/callback/:provider
// 后端 OAuth callback 完成后 302 到此页面，URL 带有 token 或 error
function OAuthCallbackPage() {
  // 1. 从 URL search params 读取 token 或 error
  //    成功: /auth/callback/feishu?token=xxx
  //    失败: /auth/callback/feishu?error=xxx
  // 2. 有 token → 存入 auth store → socket reconnect → 跳转主页
  // 3. 有 error → 展示错误信息 + "返回登录" 按钮
  // 4. 清理 URL 中的 token 参数（history.replaceState）
}
```

> 注意：此页面不发任何 API 请求。token 由后端在 OAuth 回调流程中生成并通过 URL 传递。

### 4. Auth Store 扩展

```typescript
interface User {
  id: string
  username: string
  avatar_url: string | null  // 新增
}

interface AuthState {
  // ... 现有字段
  setToken: (token: string) => Promise<void>  // 新增：OAuthCallbackPage 用于直接设置 token
}
```

`setToken()` 从 URL 接收 JWT 后，调用 `getMe()` 获取用户信息，存入 store，reconnect socket。

### 5. Auth API 扩展

```typescript
// web/packages/core/src/api/auth.ts 新增

// 获取可用 OAuth provider 列表和密码认证开关
export async function getProviders(): Promise<{ providers: string[]; password_enabled: boolean }>
```

> 注意：不需要 `oauthCallback()` 方法。OAuth 回调完全通过浏览器重定向完成，token 通过 URL 传递。

## 三、skill_registry 设计

### 现状

skill_registry 当前**无用户认证系统**：
- 无用户数据库、无 JWT、无登录页面
- 仅有 API key 用于写操作保护（`SKILL_REGISTRY_API_KEY` 环境变量）
- 后端 FastAPI + 文件系统存储，前端 React 19 + React Router v7 + Vite
- 配置通过 Pydantic Settings（`SKILL_REGISTRY_` 前缀）

### 1. 后端改造

#### 新增认证模块

```
skill_registry/
├── auth/                    # NEW
│   ├── __init__.py          # Authlib OAuth 实例
│   ├── db.py               # UserDB（与 blade-agent 同构）
│   ├── jwt.py              # JWT 签发与验证
│   ├── deps.py             # FastAPI 依赖（get_current_user_id）
│   ├── routes.py           # /api/auth/* 路由
│   └── providers.py        # Authlib provider 注册（飞书 + blade-agent）
```

#### 数据库

新增独立 SQLite 数据库 `data/auth.db`：

```sql
-- 与 blade-agent 完全一致的表结构
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    avatar_url TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    union_id TEXT,
    provider_username TEXT,
    avatar_url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id ON oauth_accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_union_id ON oauth_accounts(union_id);
```

#### Authlib Provider 注册

```python
# auth/providers.py
from authlib.integrations.starlette_client import OAuth

oauth = OAuth()

def register_providers(settings):
    providers = []

    # 飞书（优先，直连）
    if settings.feishu_app_id and settings.feishu_app_secret:
        oauth.register(
            name="feishu",
            client_id=settings.feishu_app_id,
            client_secret=settings.feishu_app_secret,
            authorize_url="https://passport.feishu.cn/suite/passport/oauth/authorize",
            access_token_url="https://passport.feishu.cn/suite/passport/oauth/token",
            userinfo_endpoint="https://passport.feishu.cn/suite/passport/oauth/userinfo",
            client_kwargs={"token_endpoint_auth_method": "client_secret_post"},
        )
        providers.append("feishu")

    # blade-agent OAuth（降级方案）
    if settings.blade_agent_client_id and settings.blade_agent_client_secret:
        oauth.register(
            name="blade-agent",
            client_id=settings.blade_agent_client_id,
            client_secret=settings.blade_agent_client_secret,
            authorize_url=f"{settings.blade_agent_url}/api/oauth/authorize",
            access_token_url=f"{settings.blade_agent_url}/api/oauth/token",
            userinfo_endpoint=f"{settings.blade_agent_url}/api/oauth/userinfo",
        )
        providers.append("blade-agent")

    return providers
```

#### blade-agent OAuth 的 userinfo 映射

```python
USERINFO_MAPPERS = {
    "feishu": lambda info: OAuthUserInfo(
        provider_user_id=info["open_id"],
        union_id=info.get("union_id"),
        username=info["name"],
        avatar_url=info.get("picture"),
    ),
    "blade-agent": lambda info: OAuthUserInfo(
        provider_user_id=info["id"],
        union_id=info.get("union_id"),  # 如用户曾飞书登录 blade-agent，此处有值
        username=info["username"],
        avatar_url=info.get("avatar_url"),
    ),
}
```

#### 配置扩展

```python
# skill_registry/config.py Settings 新增字段
class Settings(BaseSettings):
    # ... 现有字段

    # Auth
    jwt_secret: str = "skill-registry-dev-secret"
    auth_db_path: str = "./data/auth.db"

    # Feishu OAuth（直连）
    feishu_app_id: str = ""
    feishu_app_secret: str = ""

    # blade-agent OAuth（降级方案）
    blade_agent_client_id: str = ""
    blade_agent_client_secret: str = ""
    blade_agent_url: str = ""       # e.g. https://blade.example.com
```

#### 认证中间件

写操作同时支持 JWT 和 API key：

```python
# 现有: _require_api_key() 检查 SKILL_REGISTRY_API_KEY
# 变更: 优先 JWT，fallback API key（兼容 CI/CD 脚本）
async def require_auth(request: Request) -> str | None:
    """返回 user_id（JWT 登录）或 None（API key 登录）"""
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        # 先尝试 JWT
        payload = verify_token(auth[7:])
        if payload:
            return payload["sub"]
        # 再尝试 API key
        if auth[7:] == settings.api_key:
            return None
    raise HTTPException(401, "Unauthorized")
```

### 2. 前端改造

#### 登录页面

新增 `web/src/pages/LoginPage.tsx`：

```
┌──────────────────────────────┐
│     登录 Skill Registry       │
│                              │
│  [ 🔗 飞书登录 ]             │  ← 优先
│  [ 🔗 Blade 账号登录 ]       │  ← 降级
│                              │
└──────────────────────────────┘
```

- 无用户名/密码表单（skill_registry 不维护独立密码体系，仅 OAuth）
- 根据 `GET /api/auth/providers` 动态渲染

#### 路由变更

```tsx
// App.tsx（React Router v7）
<Routes>
  <Route path="/login" element={<LoginPage />} />
  <Route path="/auth/callback/:provider" element={<OAuthCallbackPage />} />
  <Route element={<AuthGuard />}>
    <Route path="/" element={<SkillListPage />} />
    <Route path="/upload" element={<UploadPage />} />
    <Route path="/skills/:org/:name" element={<SkillDetailPage />} />
    <Route path="/mcp" element={<McpPage />} />
  </Route>
</Routes>
```

#### Auth 状态管理

新增 Zustand store（需新增 zustand 依赖）：

```typescript
// web/src/stores/auth-store.ts
interface AuthState {
  token: string | null
  user: { id: string; username: string; avatar_url: string | null } | null
  loading: boolean
  error: string | null
  setToken: (token: string) => Promise<void>  // OAuthCallbackPage 接收 URL 中的 token
  checkAuth: () => Promise<void>
  logout: () => void
}
```

> 回调流程同 blade-agent：provider → 后端 → 302 前端（URL 携带 token），前端 `OAuthCallbackPage` 读取 token 后调用 `setToken()`。

#### API Client 改造

现有 `web/src/api/client.ts` 无认证头，需添加 JWT 自动注入。

### 3. 跨平台身份关联

```mermaid
graph LR
    subgraph blade-agent
        BA_USER[users 表]
        BA_OAUTH[oauth_accounts 表]
    end

    subgraph skill_registry
        SR_USER[users 表]
        SR_OAUTH[oauth_accounts 表]
    end

    subgraph "飞书"
        FS_ID[union_id: U001]
    end

    FS_ID -->|飞书登录| BA_OAUTH
    FS_ID -->|飞书登录| SR_OAUTH
    BA_OAUTH -->|user_id| BA_USER
    SR_OAUTH -->|user_id| SR_USER
    BA_OAUTH -.->|union_id: U001| SR_OAUTH
```

**关联逻辑（两个平台一致）：**

1. 用户通过飞书登录 blade-agent → `blade-agent.oauth_accounts` 记录 `union_id=U001`
2. 同一用户通过飞书登录 skill_registry → `skill_registry.oauth_accounts` 记录 `union_id=U001`
3. 两个平台通过 `union_id=U001` 识别为同一用户（各自维护独立用户表和 JWT）

**降级场景（blade-agent OAuth）：**

1. 用户通过 blade-agent OAuth 登录 skill_registry
2. blade-agent `/api/oauth/userinfo` 返回 `union_id`（如果该用户曾飞书登录）
3. skill_registry 将 `union_id` 写入 `oauth_accounts`，实现跨平台关联

> **代码复用说明**：`OAuthUserInfo` 模型、`UserDB`（含 `oauth_accounts` 操作）、`find_or_create_oauth_user` 逻辑在两个项目中同构。当前阶段先复制，后续可考虑抽取为共享包。

## 四、文件变更清单

### blade-agent 后端（新增）

| 文件 | 说明 |
|------|------|
| `server/src/blade_agent/server/oauth/__init__.py` | Authlib OAuth 实例 |
| `server/src/blade_agent/server/oauth/models.py` | 共享数据模型（OAuthUserInfo） |
| `server/src/blade_agent/server/oauth/consumer/__init__.py` | Consumer 子模块 |
| `server/src/blade_agent/server/oauth/consumer/providers.py` | Authlib provider 注册（飞书） |
| `server/src/blade_agent/server/oauth/consumer/routes.py` | OAuth Consumer 路由 |
| `server/src/blade_agent/server/oauth/provider/__init__.py` | Provider 子模块 |
| `server/src/blade_agent/server/oauth/provider/server.py` | Authlib AuthorizationServer 适配 |
| `server/src/blade_agent/server/oauth/provider/routes.py` | OAuth Provider 路由 |

### blade-agent 后端（修改）

| 文件 | 变更 |
|------|------|
| `server/src/blade_agent/server/auth.py` | User 模型加 `avatar_url`；UserDB 新增 OAuth 方法；表迁移 |
| `server/src/blade_agent/server/routes/auth.py` | 响应加 `avatar_url` 字段 |
| `server/src/blade_agent/server/app.py` | 注册 OAuth 路由 + SessionMiddleware |
| `server/src/blade_agent/server/deps.py` | 新增 `get_oauth_registry()` |
| `.env.example` | 新增 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`OAUTH_CLIENTS`、`DISABLE_PASSWORD_AUTH` |
| `pyproject.toml` | 新增依赖 `authlib` |

### blade-agent 前端（新增）

| 文件 | 说明 |
|------|------|
| `web/apps/web/src/pages/OAuthCallbackPage.tsx` | OAuth 回调处理 |

### blade-agent 前端（修改）

| 文件 | 变更 |
|------|------|
| `web/packages/core/src/api/auth.ts` | 新增 `getProviders`、`oauthCallback` |
| `web/packages/core/src/stores/auth-store.ts` | User 加 `avatar_url`；新增 `oauthLogin` |
| `web/apps/web/src/pages/LoginPage.tsx` | 动态 OAuth 按钮 |
| `web/apps/web/src/App.tsx` | 新增回调路由 |

### skill_registry 后端（新增）

| 文件 | 说明 |
|------|------|
| `skill_registry/auth/__init__.py` | 认证模块 |
| `skill_registry/auth/db.py` | UserDB（与 blade-agent 同构） |
| `skill_registry/auth/jwt.py` | JWT 签发与验证 |
| `skill_registry/auth/deps.py` | FastAPI 依赖注入 |
| `skill_registry/auth/routes.py` | Auth 路由 |
| `skill_registry/auth/providers.py` | Authlib provider 注册 |

### skill_registry 后端（修改）

| 文件 | 变更 |
|------|------|
| `skill_registry/config.py` | 新增 auth 配置字段 |
| `skill_registry/main.py` | 注册 auth 路由 + SessionMiddleware |
| `skill_registry/routers/skills.py` | 写操作认证兼容 JWT + API key |
| `.env.example` | 新增认证环境变量 |
| `pyproject.toml` | 新增依赖：authlib、bcrypt、PyJWT |

### skill_registry 前端（新增）

| 文件 | 说明 |
|------|------|
| `web/src/pages/LoginPage.tsx` | OAuth 登录页面 |
| `web/src/pages/OAuthCallbackPage.tsx` | OAuth 回调处理 |
| `web/src/stores/auth-store.ts` | Zustand auth store |
| `web/src/components/AuthGuard.tsx` | 路由认证守卫 |

### skill_registry 前端（修改）

| 文件 | 变更 |
|------|------|
| `web/src/App.tsx` | 新增 login、callback 路由 + AuthGuard |
| `web/src/api/client.ts` | JWT token 自动注入 |
| `web/src/components/Layout.tsx` | 用户头像 / 退出按钮 |
| `web/package.json` | 新增依赖：zustand |

## 五、测试策略

### blade-agent 后端测试

1. **单元测试** — Authlib provider 集成（mock HTTP）
   - `test_feishu_authorize_url` — 验证重定向 URL
   - `test_feishu_callback` — 模拟 code 换 token + userinfo
2. **集成测试** — OAuth 全流程
   - `test_oauth_new_user` — 首次登录创建用户
   - `test_oauth_existing_user` — 已关联用户登录
   - `test_oauth_link_by_union_id` — union_id 关联
   - `test_oauth_state_validation` — state 校验（Authlib 自动）
3. **数据库测试** — 迁移和 CRUD
   - `test_users_migration` — avatar_url + password_hash 可空
   - `test_oauth_accounts_crud` — OAuth 账号操作
   - `test_unique_username` — 用户名冲突处理
4. **OAuth Provider 测试**
   - `test_authorize_endpoint` — client_id + redirect_uri 验证
   - `test_token_exchange` — code 换 token
   - `test_userinfo` — 获取用户信息
   - `test_code_expiry_reuse` — code 过期和重复使用

### skill_registry 后端测试

1. `test_feishu_oauth_flow` — 飞书 OAuth 全流程
2. `test_blade_agent_oauth_flow` — blade-agent OAuth 全流程
3. `test_union_id_association` — 跨平台 union_id 关联
4. `test_jwt_and_apikey_coexist` — JWT + API key 双认证兼容

## 六、安全考虑

1. **CSRF 防护**: Authlib 自动通过 SessionMiddleware 生成和验证 `state` 参数
2. **Secret 保护**: 飞书 App Secret 和 OAuth client secret 仅存在后端环境变量
3. **Code 安全**: Authorization code 一次性使用、5 分钟过期、绑定 redirect_uri
4. **Token 安全**: OAuth Provider 签发的 access_token 为 JWT（含 exp），1 小时有效期
5. **Redirect URI 白名单**: Authlib AuthorizationServer 严格校验
6. **密码安全**: OAuth 用户 password_hash 为 NULL，`verify()` 方法返回 None
7. **Session 安全**: SessionMiddleware 使用 JWT_SECRET 签名 cookie，仅用于 OAuth state 临时存储
8. **公网部署**: `DISABLE_PASSWORD_AUTH=true` 时禁用密码注册/登录，仅允许 OAuth（飞书）登录
9. **非 HTTPS 环境**: SessionMiddleware 设置 `https_only=False`，允许 HTTP cookie。断网局域网中飞书不可用，仅密码登录和 blade-agent OAuth 可用。生产公网环境应通过反向代理强制 HTTPS
