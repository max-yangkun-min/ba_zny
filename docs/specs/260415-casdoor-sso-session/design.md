# 技术设计

## 架构概览

本次不重写鉴权体系，而是在现有 Casdoor OAuth + 本地 token 模式上补齐两类体验缺口：

1. 登录页自动发起统一登录，避免用户再手动点击。
2. 两端 token / session 生命周期统一为 7 天。

```mermaid
flowchart LR
    User["用户访问业务页"] --> Guard["前端鉴权判断"]
    Guard -->|未登录且仅有 Casdoor| Login["自动跳转 OAuth authorize"]
    Login --> Casdoor["Casdoor"]
    Casdoor --> Callback["业务系统 OAuth callback"]
    Callback --> Next["回到 next 页面"]
```

## 方案

### blade-agent

- 在 `LoginPage.tsx` 中增加自动统一登录逻辑：
  - 仅当 `providers === ["casdoor"]` 时自动发起。
  - 若存在 `next`，继续沿用现有回跳参数。
- 在 `auth.py` 中为本地 JWT 增加 168 小时过期时间。
- 在 `app.py` 的 `SessionMiddleware` 中显式设置 `max_age=604800`。

### skill_registry

- 在 `web/src/pages/LoginPage.tsx` 中增加自动统一登录逻辑。
- 在 `auth/jwt.py` 中把 JWT 过期时间从 24 小时改为 168 小时。
- 在 `main.py` 的 `SessionMiddleware` 中显式设置 `max_age=604800`。

## 测试策略

- 后端单测验证 JWT 过期时间与 SessionMiddleware 配置。
- 前端测试或最小单测验证登录页在单一 Casdoor provider 下自动跳转。
- 保留现有 OAuth 回调测试，确认 `next` 和错误回跳不回归。

## 安全考虑

- 本轮不新增跨系统共享 token。
- 继续沿用现有 `state` 与可信 `redirect_uri` 校验。
- 通过限制“仅单一 Casdoor provider 时自动跳转”，避免覆盖多登录方式场景。
