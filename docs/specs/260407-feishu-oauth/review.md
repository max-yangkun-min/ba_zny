# 代码审查结论

## 审查范围

- blade-agent 当前 `git diff`
- skill_registry 当前 `git diff`

## 已修复问题

### 1. OAuth consumer 存在任意重定向与 token 泄露风险

- 问题位置：
  - `blade-agent/server/src/blade_agent/server/oauth/consumer/routes.py`
  - `skill_registry/skill_registry/auth/routes.py`
- 问题描述：
  - `authorize` 端点直接接受前端传入的 `redirect_uri` 并在登录成功后拼接 `token` 回跳，未校验来源域名。
  - 攻击者可构造恶意 `redirect_uri`，诱导用户完成 OAuth 后把 JWT 重定向到外部站点。
- 修复结果：
  - 新增 `redirect_uri` 来源校验，仅允许当前请求来源、`Referer` 来源或显式配置白名单来源。
  - 新增环境变量：
    - `OAUTH_ALLOWED_REDIRECT_ORIGINS`
    - `SKILL_REGISTRY_OAUTH_ALLOWED_REDIRECT_ORIGINS`

### 2. OAuth 回调链路未将 `redirect_uri` 与 `state` 绑定

- 问题位置：
  - `blade-agent/server/src/blade_agent/server/oauth/consumer/routes.py`
  - `skill_registry/skill_registry/auth/routes.py`
- 问题描述：
  - 原实现把 `redirect_uri` 固定写入单个 session key，多标签页并发发起 OAuth 时会互相覆盖。
  - 先发起的授权回调可能跳到后发起标签页的回调地址，属于明显逻辑错误和边界条件缺陷。
- 修复结果：
  - `authorize` 时显式生成 `state`
  - 按 `provider + state` 写入 session
  - `callback` 时按同一 `state` 取回并清理对应 `redirect_uri`

### 3. SessionMiddleware 运行依赖缺失，服务启动即失败

- 问题位置：
  - `blade-agent/server/pyproject.toml`
  - `skill_registry/pyproject.toml`
- 问题描述：
  - 两个项目都新增了 `SessionMiddleware`，但依赖中缺少 `itsdangerous`。
  - 实际导入时会抛出 `ModuleNotFoundError: No module named 'itsdangerous'`，属于启动级阻塞问题。
- 修复结果：
  - 两个项目均补充 `itsdangerous` 依赖
  - blade-agent 同步更新 `uv.lock`

### 4. JWT 默认 secret 长度不足，存在弱密钥风险

- 问题位置：
  - `blade-agent/server/src/blade_agent/server/auth.py`
  - `blade-agent/.env.example`
  - `skill_registry/skill_registry/config.py`
  - `skill_registry/.env.example`
- 问题描述：
  - 原默认 secret 长度低于 HS256 推荐值，测试时已触发 PyJWT 弱密钥警告。
- 修复结果：
  - 两个项目的默认 JWT secret 均提升到 32 字节以上

## 复审结论

- 当前 diff 在完成上述修复后，未发现新的阻塞性 Bug、安全漏洞或明显性能问题。
- 本轮审查未发现需要继续阻塞合入的剩余问题。
