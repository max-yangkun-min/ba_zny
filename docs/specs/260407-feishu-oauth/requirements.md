# 需求文档 — OAuth 统一身份认证（飞书 + Blade Agent 自有 OAuth）

## 简介

为 **blade-agent** 和 **skill_registry** 两个独立平台构建统一身份认证体系：

1. **飞书 OAuth** — 主要登录方式，用户通过飞书账号登录任一平台，获取用户名和头像，两个平台通过飞书 `union_id` 识别同一用户
2. **Blade Agent 自有 OAuth** — 备用登录方式，当飞书不可用时，skill_registry 可通过 blade-agent 作为 OAuth Provider 完成登录，复用 blade-agent 的用户体系
3. **OAuth 模块独立可插拔** — 认证模块与业务解耦，支持未来对接其他 OAuth provider

## 背景

### 涉及平台

| 平台 | 说明 |
|------|------|
| **blade-agent** | 本项目，FastAPI + React，当前使用 JWT + 用户名/密码认证，SQLite 存储 |
| **skill_registry** | 独立项目/仓库，技能注册平台，需接入 OAuth 登录 |

### 当前 blade-agent 认证系统

- **后端**: JWT + bcrypt + SQLite，API: `/api/auth/register`、`/api/auth/login`、`/api/auth/me`
- **前端**: Zustand auth store + LoginPage 组件，仅支持用户名/密码表单
- 用户表结构：`users(id, username, password_hash, created_at)`

### 飞书身份标识说明

| 标识 | 含义 | 跨应用唯一性 |
|------|------|-------------|
| `open_id` | 用户在**单个应用**内的唯一 ID | 不同应用不同 |
| `union_id` | 用户在**同一企业**所有应用下的唯一 ID | 同企业内一致 |

> **关键决策**：blade-agent 和 skill_registry 必须属于同一飞书企业自建应用（或同一应用），使用 **`union_id`** 作为跨平台用户关联键。

### 认证架构总览

```
┌─────────────────┐      ┌─────────────────┐
│  skill_registry │      │   blade-agent   │
│    (前端)        │      │    (前端)        │
└───────┬─────────┘      └───────┬─────────┘
        │                        │
        │  ┌──────────────────┐  │
        ├─▶│   飞书 OAuth     │◀─┤  主要方式：两个平台都可直连飞书
        │  └──────────────────┘  │
        │                        │
        │  ┌──────────────────┐  │
        └─▶│ blade-agent 自有  │  │  备用方式：skill_registry → blade-agent OAuth
           │  OAuth Provider  │◀─┘  (blade-agent 既是 consumer 也是 provider)
           └──────────────────┘
```

- **blade-agent** 登录方式：飞书 OAuth / 用户名密码
- **skill_registry** 登录方式：飞书 OAuth / blade-agent OAuth（飞书不可用时的降级方案）

## 需求

### 需求 1 — 可插拔 OAuth 模块架构

**用户故事：** 作为开发者，我希望 OAuth 接入层是独立模块，与业务逻辑解耦，以便未来快速对接新的 OAuth provider（如 GitHub、Google）。

#### 验收标准

1. OAuth 模块应定义统一的 provider 接口/协议，每个 provider 实现：获取授权 URL、用 code 换 token、获取用户信息三个核心方法
2. 新增 OAuth provider 只需实现该接口并注册，无需修改路由层或业务逻辑
3. 路由层应按 `/api/auth/oauth/{provider}/authorize` 和 `/api/auth/oauth/{provider}/callback` 的模式统一派发，而非为每个 provider 写独立路由
4. 各 provider 的配置（App ID、Secret 等）通过环境变量注入，未配置的 provider 自动从可用列表中排除

### 需求 2 — 飞书 OAuth 后端接入

**用户故事：** 作为用户，我希望能使用飞书账号登录 blade-agent 和 skill_registry。

#### 验收标准

1. 飞书 OAuth 作为需求 1 中定义的 provider 接口的一个实现
2. `GET /api/auth/oauth/feishu/authorize` 返回飞书授权页面的完整 URL（包含 `app_id`、`redirect_uri`、`state`）
3. `POST /api/auth/oauth/feishu/callback` 接收前端传来的 `code` 和 `state`，使用飞书 Open API 换取 `user_access_token`，获取用户身份信息（`open_id`、`union_id`、`name`、`avatar_url`）
4. 首次登录自动创建本地用户并关联飞书身份；再次登录通过已有关联直接签发 JWT
5. 接口返回格式：`{token, user: {id, username, avatar_url}}`；现有 `/api/auth/login`、`/api/auth/register`、`/api/auth/me` 同步返回 `avatar_url`（密码用户为 `null`）
6. 飞书配置通过环境变量 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 注入
7. 未配置时，飞书不出现在可用 provider 列表中

### 需求 3 — Blade Agent 自有 OAuth Provider

**用户故事：** 作为 skill_registry 用户，当飞书不可用时，我希望能通过 blade-agent 的账号登录 skill_registry。

#### 验收标准

1. blade-agent 应实现标准 OAuth 2.0 Authorization Code 流程作为 **Provider 端**，包含：
   - `GET /api/oauth/authorize` — 展示授权确认页面（或自动授权），接受 `client_id`、`redirect_uri`、`response_type`、`state`、`scope` 参数
   - `POST /api/oauth/token` — 用 `code` 换取 `access_token`
   - `GET /api/oauth/userinfo` — 用 `access_token` 获取用户信息（`id`、`username`、`avatar_url`、`union_id`）
2. blade-agent 应维护 OAuth client 注册信息（`client_id`、`client_secret`、`allowed_redirect_uris`），skill_registry 作为已注册 client
3. 用户在 blade-agent 已登录（无论是通过飞书还是密码），即可授权 skill_registry 访问
4. skill_registry 收到的用户信息中应包含 `union_id`（如果该用户曾通过飞书登录），便于跨平台身份关联
5. OAuth client 配置可通过环境变量或配置文件管理

### 需求 4 — 用户模型扩展（跨平台统一身份）

**用户故事：** 作为开发者，我希望用户模型能支持多种第三方身份关联，并通过 `union_id` 在两个平台之间识别同一用户。

#### 验收标准

1. 新增 `oauth_accounts` 表：`(user_id, provider, provider_user_id, union_id, provider_username, avatar_url, created_at)`
2. `provider_user_id` 存储 provider 侧用户 ID（飞书为 `open_id`），`union_id` 存储飞书 `union_id`（跨应用唯一）
3. `users` 表新增 `avatar_url` 字段
4. 一个本地用户可关联多个 OAuth provider
5. OAuth 自动创建的用户 `password_hash` 为空（仅 OAuth 登录）
6. OAuth 自动创建的用户 `username` 使用 provider 侧昵称；若已占用则自动添加随机后缀
7. 每次 OAuth 登录时更新 `users.avatar_url` 和 `oauth_accounts` 中的 `provider_username`、`avatar_url`，保持同步
8. 两个平台使用相同的 `oauth_accounts` 表结构和 `union_id` 关联逻辑

### 需求 5 — 前端登录页面改造

**用户故事：** 作为终端用户，我希望登录页面根据后端配置动态展示可用的登录方式。

#### 验收标准

1. 后端提供 `GET /api/auth/providers` 接口，返回当前可用的 OAuth provider 列表（如 `{providers: ["feishu", "blade-agent"]}`），无需认证
2. LoginPage 根据 providers 列表动态渲染 OAuth 登录按钮（如"飞书登录"），位于现有用户名/密码表单下方
3. 未配置任何 OAuth provider 时，仅展示用户名/密码登录（blade-agent 的内建方案始终可用）
4. 点击 OAuth 按钮后重定向到对应 provider 的授权页面
5. OAuth 登录失败时，在登录页面展示友好的错误提示

### 需求 6 — OAuth 回调处理

**用户故事：** 作为终端用户，我希望第三方授权后能自动回到应用并完成登录，无需手动操作。

#### 验收标准

1. 前端应有统一的 OAuth 回调路由 `/auth/callback/{provider}`，用于接收授权重定向携带的 `code` 和 `state`
2. 回调页面展示加载状态，自动将 `code` 发送到后端换取 JWT
3. 登录成功后自动跳转到主页面
4. `state` 校验失败（CSRF 防护）时展示错误提示并引导重试
5. `code` 过期或无效时展示错误提示并引导重试

### 需求 7 — skill_registry 接入

**用户故事：** 作为同时使用两个平台的用户，我希望用同一身份登录后被识别为同一个人。

#### 验收标准

1. skill_registry 作为 OAuth Consumer 支持两种 provider：飞书（直连）和 blade-agent（降级方案）
2. skill_registry 采用与 blade-agent 相同的 `oauth_accounts` 表结构和 `union_id` 关联逻辑
3. 两个平台各自维护独立的用户表和 JWT，通过 `union_id` 关联同一用户
4. skill_registry 通过 blade-agent OAuth 登录时，若用户在 blade-agent 侧有 `union_id`（曾飞书登录），该 `union_id` 应传递到 skill_registry 侧
5. 飞书可用时优先飞书登录；飞书不可用时降级到 blade-agent OAuth

## 非功能性需求

1. **安全性**: OAuth 流程必须使用 `state` 参数防 CSRF；`code` 换 `token` 在后端完成，不暴露 Secret；blade-agent 作为 Provider 时，authorization code 应有短有效期且一次性使用
2. **模块独立性**: OAuth 模块作为独立层存在，provider 实现可插拔注册，新增 provider 不触碰业务代码
3. **向后兼容**: 现有用户名/密码登录不受影响；所有认证 API 统一扩展 `avatar_url` 字段
4. **跨平台一致性**: 两个平台的 OAuth 表结构、`union_id` 关联逻辑一致
5. **降级能力**: 飞书不可用时，blade-agent 自身的用户名/密码登录不受影响；skill_registry 可降级到 blade-agent OAuth
