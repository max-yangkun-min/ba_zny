# 需求文档

## 简介

本需求适配 blade-oauth 的不透明 UUID PAT 与中心化校验方案。下游服务继续通过 `blade-auth-client` 使用 `auth.verify(token)` 获取用户身份，但不再配置或使用 `pat.signing_secret`，也不再离线验签 PAT。关联：blade-hq/blade-oauth#54。

## 需求

### 需求 1 - 下游 PAT 校验透明切换

**用户故事：** 作为业务服务开发者，我想保持现有鉴权调用链基本不变，以便升级 SDK 后即可使用 blade-oauth 的中心化 PAT 校验。

#### 验收标准

1. 当请求携带 `Authorization: Bearer sk-blade-v3-...` 时，那么系统应该调用 `blade-auth-client` 的 `verify()` 并接受其返回的用户声明。
2. 当 `verify()` 返回 `typ=pat` 的声明时，那么系统应该按现有用户 provisioning / 本地用户映射流程继续处理。
3. 当 PAT 无效或 blade-oauth 校验失败时，那么系统应该返回认证失败，不应该绕过为匿名用户。

### 需求 2 - 使用 blade-oauth 签发会话/下游 PAT

**用户故事：** 作为 Blade Agent 智能体，我想拿到代表当前用户的 PAT 调用 Skill Registry，以便下游服务看到正确用户身份。

#### 验收标准

1. 当服务需要为当前用户生成临时 PAT 时，那么系统应该通过 `blade-auth-client`/blade-oauth 签发或在 mock 模式下使用 `mock_pat()`。
2. 当当前请求已经携带可透传的 blade-oauth PAT/JWT 时，那么系统应优先保持用户身份一致。
3. 当无法签发用户级 PAT 时，那么系统应该快速失败并给出明确错误，而不是使用服务级令牌冒充用户。

### 需求 3 - 移除共享 PAT 密钥配置

**用户故事：** 作为部署负责人，我想删除下游服务中的 `pat.signing_secret`，以便服务不再持有可伪造 PAT 的共享密钥。

#### 验收标准

1. 当加载新版配置时，如果没有 `pat.signing_secret`，那么系统应该正常启动。
2. 当示例配置展示 OAuth 连接方式时，那么应该强调 `oauth.internal_endpoint` 指向 blade-oauth，而不是配置 PAT 签名密钥。
3. 当旧配置仍包含 `pat.signing_secret` 时，那么 SDK 可以兼容读取但下游不应依赖该字段。

### 需求 4 - blade-oauth 不可达时快速失败

**用户故事：** 作为接口调用方，我想在认证服务不可达时快速收到失败响应，以便请求不会长期挂起。

#### 验收标准

1. 当中心化 PAT 校验网络失败时，那么请求应该返回 401 或 503，而不是长时间等待。
2. 当短时间内重复校验同一个有效 PAT 时，系统可以通过 SDK 或服务内缓存降低请求量，但缓存不得影响吊销的可接受时效。
