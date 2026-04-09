# 实施计划

## blade-agent 后端

- [x] 1. 数据库迁移 + UserDB 扩展
  - `auth.py`: users 表新增 `avatar_url` 列（ALTER TABLE + try/except 幂等）
  - `auth.py`: 新建 `oauth_accounts` 表和索引
  - `auth.py`: 新建 `oauth_authorization_codes` 表（Provider 端用）
  - `auth.py`: User 模型添加 `avatar_url: str | None` 字段
  - `auth.py`: `create_oauth_user()` — 创建 OAuth 用户（password_hash=""）
  - `auth.py`: `find_or_create_oauth_user()` — OAuth 登录核心逻辑（含 union_id 关联）
  - `auth.py`: `link_oauth()`, `update_avatar()`, `ensure_unique_username()`
  - `auth.py`: `verify()` 兼容空 password_hash
  - `auth.py`: `get_by_id()` 返回 avatar_url
  - _需求：4_

- [x] 2. 现有认证接口扩展 avatar_url
  - `routes/auth.py`: register/login/me 响应统一加 `avatar_url` 字段
  - `routes/auth.py`: register/login 检查 `DISABLE_PASSWORD_AUTH` 环境变量，返回 403
  - _需求：2, 5_

- [x] 3. OAuth Consumer 模块（Authlib + 飞书）
  - `oauth/__init__.py`: Authlib OAuth 实例
  - `oauth/models.py`: OAuthUserInfo 模型
  - `oauth/consumer/__init__.py`
  - `oauth/consumer/providers.py`: register_providers() — 飞书注册 + provider 列表管理
  - `oauth/consumer/routes.py`: GET /providers, GET /{provider}/authorize, GET /{provider}/callback
  - 回调链路：provider → 后端 → 302 前端（URL 携带 token 或 error）
  - `app.py`: 添加 SessionMiddleware + 注册 OAuth consumer 路由
  - `deps.py`: init_deps 中调用 register_providers()
  - `.env.example`: 新增 FEISHU_APP_ID, FEISHU_APP_SECRET, DISABLE_PASSWORD_AUTH
  - `pyproject.toml`: 新增 authlib, httpx 依赖
  - _需求：1, 2, 5_

- [x] 4. OAuth Provider 模块（blade-agent 作为授权服务器）
  - `oauth/provider/__init__.py`
  - `oauth/provider/server.py`: FastAPIAuthorizationServer + AuthorizationCodeGrant（Authlib 适配）
  - `oauth/provider/routes.py`: GET /api/oauth/authorize, POST /api/oauth/token, GET /api/oauth/userinfo
  - Provider JWT 与登录 JWT 隔离（type="provider", aud=client_id）
  - OAuth client 配置解析（JSON 格式 OAUTH_CLIENTS 环境变量）
  - Authorization code CRUD（save/query/delete）
  - `app.py`: 注册 OAuth provider 路由
  - `.env.example`: 新增 OAUTH_CLIENTS
  - _需求：3_

- [x] 5. 后端单元测试
  - test_oauth_user_db: UserDB OAuth 扩展方法测试
  - test_oauth_consumer: Authlib consumer 路由测试（mock 飞书 API）
  - test_oauth_provider: Provider 端点测试（authorize, token, userinfo）
  - test_disable_password: DISABLE_PASSWORD_AUTH 开关测试
  - _需求：1-4_

## blade-agent 前端

- [x] 6. Auth Store + API 扩展
  - `api/auth.ts`: 新增 getProviders()
  - `stores/auth-store.ts`: User 类型加 avatar_url, 新增 setToken() action
  - AuthResponse 类型扩展 avatar_url
  - _需求：5_

- [x] 7. OAuthCallbackPage + 路由
  - `pages/OAuthCallbackPage.tsx`: 从 URL 读取 token/error，存入 store 或展示错误
  - `App.tsx`: 新增 /auth/callback/:provider 路由（在 MainApp 外部）
  - _需求：6_

- [x] 8. LoginPage 改造
  - 页面加载时调用 getProviders()
  - 根据 password_enabled 条件渲染用户名/密码表单
  - 动态渲染 OAuth 按钮（飞书）
  - 点击 OAuth 按钮跳转到 backendUrl + authorize 端点
  - _需求：5_

## skill_registry 后端

- [x] 9. 认证模块搭建
  - `auth/__init__.py`, `auth/db.py`, `auth/jwt.py`, `auth/deps.py`
  - UserDB（与 blade-agent 同构）：users 表 + oauth_accounts 表
  - JWT 签发/验证
  - get_current_user_id 依赖注入
  - `config.py`: 新增 jwt_secret, auth_db_path, feishu_*, blade_agent_* 配置
  - `pyproject.toml`: 新增 authlib, bcrypt, PyJWT, httpx 依赖
  - _需求：7_

- [x] 10. OAuth Consumer（飞书 + blade-agent）
  - `auth/providers.py`: register_providers() — 飞书 + blade-agent 双 provider
  - `auth/routes.py`: /api/auth/providers, /api/auth/oauth/{provider}/authorize, callback, /api/auth/me
  - USERINFO_MAPPERS 包含 feishu 和 blade-agent 映射
  - `main.py`: 添加 SessionMiddleware + 注册 auth 路由
  - `routers/skills.py`: 写操作认证兼容 JWT + API key
  - `.env.example`: 新增认证相关环境变量
  - _需求：7_

## skill_registry 前端

- [x] 11. Auth 基础设施
  - `stores/auth-store.ts`: Zustand auth store（setToken, checkAuth, logout）
  - `api/client.ts`: JWT token 自动注入
  - `components/AuthGuard.tsx`: 路由认证守卫
  - `package.json`: 新增 zustand 依赖
  - _需求：7_

- [x] 12. 登录页 + 回调页 + 路由改造
  - `pages/LoginPage.tsx`: OAuth 登录按钮（飞书 + blade-agent）
  - `pages/OAuthCallbackPage.tsx`: 从 URL 读取 token/error
  - `App.tsx`: 新增 /login, /auth/callback/:provider 路由 + AuthGuard
  - `components/Layout.tsx`: 用户头像 / 退出按钮
  - _需求：7_
