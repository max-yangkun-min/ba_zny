# NPM SDK 自动连接与授权技术设计

## 1. 架构概览

本功能分为三个层次：

1. `@blade-hq/agent-kit/client` 负责默认地址推导、服务探测、授权窗口编排、Token 保存和连接状态。
2. `@blade-hq/agent-kit/react` 提供可复用的连接按钮、连接面板与状态 Hook，不把认证逻辑重复实现到组件中。
3. Blade Agent Server 提供网页 SDK 专用的授权确认页、一次性授权码兑换接口和持久化授权码存储。

```mermaid
sequenceDiagram
    participant App as 第三方业务页面
    participant SDK as Agent Kit
    participant Popup as 授权窗口
    participant BA as Blade Agent Server
    participant DB as 平台数据库

    App->>SDK: 初始化（无 baseUrl / PAT）
    SDK->>SDK: 当前协议 + hostname + 8020
    SDK->>BA: GET /api/health
    BA-->>SDK: service + sdk_auth_version
    App->>SDK: 用户点击连接
    SDK->>Popup: window.open(authorize URL)
    Popup->>BA: GET /api/auth/sdk/authorize
    alt 尚未登录
        BA-->>Popup: 跳转现有登录页
        Popup->>BA: 登录后返回 authorize
    end
    BA->>DB: 保存授权确认 nonce（hash）
    BA-->>Popup: 展示账号、来源和授权范围
    Popup->>BA: POST 允许 + confirmation token
    BA->>DB: 原子消费确认 nonce，写入授权 code（hash）
    BA-->>Popup: completion HTML
    Popup-->>SDK: postMessage(code, state)
    SDK->>BA: POST /api/auth/sdk/token
    BA->>DB: 原子消费 code
    BA-->>SDK: PAT + user
    SDK->>SDK: 保存认证信息、建立 Socket
```

## 2. 关键设计决策

### 2.1 默认 Base URL

`BladeClientOptions.baseUrl` 改为可选。浏览器环境缺省时调用 `resolveBladeBaseUrl()`：

```ts
new URL(`${window.location.protocol}//${window.location.hostname}`)
url.port = String(options.port ?? 8020)
```

实现使用 `URL` API，正确处理 IPv6。结果不包含 path、query 和 hash。

配置优先级：

1. 显式完整 `baseUrl`
2. 显式 `port` + 页面协议/hostname
3. 页面协议/hostname + `8020`

完整 `baseUrl` 与 `port` 同时传入时拒绝初始化，避免两套值静默冲突。Node.js/SSR 没有 `window.location` 时必须显式传入 `baseUrl`。

现有 `new BladeClient({ baseUrl, token })` 保持原行为。`baseUrl: ""` 不再回退到页面 origin，而等价于未配置并走新默认推导。

### 2.2 授权协议不复用 Chrome 回跳 URI

Chrome 插件依赖 `chrome.identity.launchWebAuthFlow()` 和固定的 `*.chromiumapp.org` 地址，普通网页无法使用。网页 SDK 新增 `/api/auth/sdk/*` 路由，但复用以下成熟语义：

- 未登录时进入现有 `/api/auth/login?next=...`；
- 登录后显示明确授权确认；
- 使用高熵 `state` 和短时一次性 code；
- code 换取现有用户 PAT。

授权窗口不跳转到任意第三方 URL。允许或拒绝后，后端直接返回同源 completion HTML，通过：

```js
window.opener.postMessage(payload, exactClientOrigin)
```

通知发起页面。PAT 只出现在 `/token` 的 JSON 响应体中，不经过 URL、窗口消息或 HTML。

### 2.3 授权来源校验

`client_origin` 必须是规范化后的 HTTP(S) origin：

- 只允许 `http` / `https`；
- 禁止 username/password；
- 禁止 path、query、fragment；
- 规范化结果必须与输入完全一致；
- 授权页醒目展示该 origin。

SDK 接收 completion 消息时同时校验：

- `event.origin === new URL(baseUrl).origin`；
- `event.source === popupWindow`；
- 消息 namespace 和版本；
- 返回 state 与内存中 state 一致。

后端兑换 code 时再次校验 code 绑定的 `client_origin` 和 state hash。

### 2.4 持久化一次性凭据

新增 `sdk_authorization_tokens` 表：

| 字段 | 类型 | 说明 |
|---|---|---|
| `token_hash` | Text PK | confirmation/code 的 SHA-256，不保存明文 |
| `kind` | Text | `confirmation` 或 `authorization_code` |
| `user_id` | Text | 授权用户 |
| `client_origin` | Text | 精确业务页面 origin |
| `state_hash` | Text | state 的 SHA-256 |
| `expires_at` | Text | UTC ISO 时间 |
| `consumed_at` | Text nullable | 一次性消费时间 |
| `created_at` | Text | 创建时间 |

确认 token 和授权 code 都使用 `secrets.token_urlsafe(32)`。数据库只保存 hash。消费使用带 `consumed_at IS NULL` 和 `expires_at > now` 条件的原子 `UPDATE`，只有受影响行数为 1 时才成功，兼容 SQLite 与 PostgreSQL，并支持多 worker。

GET 授权页先写入 `confirmation`；用户允许时原子消费 confirmation、确保用户 PAT 可用，再写入 `authorization_code`。拒绝时消费 confirmation 并返回拒绝消息。过期记录在创建/消费路径限量清理，不新增后台工作流。

PostgreSQL 增加 Alembic migration；SQLite 继续由共享 `Base.metadata.create_all()` 创建新表。

### 2.5 PAT 语义

授权成功后复用现有 `ensure_user_pat()` 和 `first_active_v3_plaintext()`：

- 已有活跃 v3 PAT 时直接复用；
- 没有时，使用当前登录请求的 bearer 身份创建；
- 无法签发 PAT 时不创建授权 code，授权页显示可恢复错误；
- 本期“断开连接”仅删除第三方页面本地保存的 PAT，不撤销账户级 PAT。

不新增 SDK 专属身份、Refresh Token 或额外环境变量。

## 3. SDK 客户端设计

### 3.1 公共类型

```ts
export interface BladeClientOptions {
  baseUrl?: string
  port?: number
  token?: string | (() => string | null | undefined)
  authStorage?: BladeAuthStorage | false
  fetchImpl?: typeof fetch
  onRefreshSuccess?: () => void | Promise<void>
}

export interface BladeAuthStorage {
  get(key: string): BladeStoredAuth | null | Promise<BladeStoredAuth | null>
  set(key: string, value: BladeStoredAuth): void | Promise<void>
  remove(key: string): void | Promise<void>
}

export type BladeConnectionStatus =
  | "checking_service"
  | "service_unavailable"
  | "signed_out"
  | "waiting_for_authorization"
  | "connecting"
  | "connected"
  | "expired"
  | "configuration_error"
```

新增结构化 `BladeConnectionError`，错误类别包括 `invalid_url`、`service_unreachable`、`not_blade_agent`、`incompatible_server`、`mixed_content`、`popup_blocked`、`popup_closed`、`authorization_denied`、`authorization_expired`、`origin_mismatch` 和 `token_exchange_failed`。

### 3.2 AuthResource 扩展

`client.auth` 增加：

```ts
probe(): Promise<BladeServiceInfo>
restore(): Promise<BladeConnectionSnapshot>
connectWithPopup(options?: PopupOptions): Promise<BladeAuthenticatedUser>
disconnect(): Promise<void>
retry(): Promise<BladeConnectionSnapshot>
getConnectionSnapshot(): BladeConnectionSnapshot
subscribe(listener: () => void): () => void
```

认证状态由 `AuthResource` 持有，React 与其他框架共用。显式 `options.token` 存在时进入外部管理模式：不读取、不写入 SDK auth storage，也不允许 `disconnect()` 删除调用方 Token。

### 3.3 Token 存储

默认浏览器存储实现使用 `localStorage`。localStorage 已按业务页面 origin 隔离，key 再包含规范化后的后端 Base URL：

```text
blade-agent:auth:v1:<encoded-base-url>
```

值包含 PAT、用户摘要和保存时间，不包含授权 code。读取失败、JSON 损坏或存储被浏览器禁用时降级为当前页面内存存储，不阻塞登录，并在技术详情中标记未持久化。

支持 `authStorage: false` 使用纯内存，或传入自定义异步存储。

### 3.4 Base URL 切换

`setBaseUrl()` 保留现有同步签名，并执行：

1. 取消正在进行的授权监听和旧 popup；
2. 断开并丢弃旧 Socket；
3. 清空内存中的受管 Token、用户和订阅状态；
4. 更新 storage key；
5. 异步恢复新后端对应的认证信息并探测服务。

旧后端 localStorage 记录不删除，用户切回旧地址时可恢复；但任何请求都只读取当前 Base URL 对应的 Token。

### 3.5 服务探测

公开的 `GET /api/health` 响应扩展为：

```json
{
  "status": "ok",
  "service": "blade-agent",
  "sdk_auth_version": "1"
}
```

SDK 设置有限超时，并检查 `service` 和协议版本。浏览器在发请求前即可识别 HTTPS 页面访问 HTTP 后端的混合内容配置，返回专门错误，无意义网络重试不会开始。

## 4. React 设计

新增：

- `useBladeConnection()`：基于 `useSyncExternalStore` 订阅 `client.auth`；
- `BladeConnectionButton`：只提供主操作和紧凑状态；
- `BladeConnectionPanel`：提供实际地址、地址编辑、服务检测、账号、连接/断开、重试和可折叠技术详情。

组件文案使用业务语言：

- “连接 Blade Agent”
- “正在检查服务”
- “请在新窗口中完成授权”
- “无法连接到 Blade Agent”
- “登录已失效，请重新连接”
- “断开连接”

组件允许 `className`、关键区域 classNames、文案覆盖和事件回调；不修改 `components/ui` 下的 shadcn 组件。

## 5. 后端 API

### 5.1 服务探测

`GET /api/health`

- 无需登录；
- 返回服务标识和 SDK 授权协议版本；
- 保留现有 `status: "ok"`。

### 5.2 打开授权页

`GET /api/auth/sdk/authorize?client_origin=<origin>&state=<state>`

- 校验 origin 和 state 长度；
- 未登录则跳转现有登录，`next` 只指回同一后端的当前授权 URL；
- 已登录则写入 confirmation token 并展示确认页。

### 5.3 确认授权

`POST /api/auth/sdk/authorize`

Form 字段：`confirmation_token`、`decision=allow|deny`。

- 原子消费 confirmation；
- 再次确认当前登录用户与记录一致；
- allow 时确保 PAT 可用并签发 code；
- 返回 completion HTML，通过精确 `targetOrigin` 回传结果；
- 设置 `Cache-Control: no-store`、`Referrer-Policy: no-referrer` 和严格 CSP。

### 5.4 兑换 Token

`POST /api/auth/sdk/token`

```json
{
  "code": "...",
  "state": "...",
  "client_origin": "https://app.example.com"
}
```

成功响应：

```json
{
  "access_token": "sk-blade-v3-...",
  "token_type": "Bearer",
  "user": {
    "id": "...",
    "username": "...",
    "display_name": "...",
    "avatar_url": null
  }
}
```

失败统一返回稳定错误 code 和非敏感中文提示。code 无效、过期、已消费或绑定信息不一致时，不暴露具体是哪一项，避免探测。

## 6. 安全考虑

- PAT 不进入 URL、HTML、`postMessage` 或日志。
- confirmation/code 只在数据库保存 SHA-256。
- completion 页面使用严格 `script-src` nonce 或哈希，禁止外部资源。
- 授权页不接受任意 redirect URL，因此不存在开放跳转。
- origin 和 state 在授权页、code 记录、窗口消息、兑换请求四处绑定。
- 授权窗口必须由用户手势打开；SDK 不自动弹窗。
- localStorage PAT 面临宿主页面 XSS 风险，文档明确说明，并提供内存/自定义存储。
- 后端 access log 可能记录 authorize 查询中的 origin/state；state 不作为凭据，日志不得记录 confirmation、code 或 PAT。

## 7. 容错与状态恢复

| 场景 | SDK 行为 | 用户引导 |
|---|---|---|
| 默认地址不可达 | 进入 `service_unavailable` | 检查服务是否启动、编辑地址、重试 |
| HTTPS → HTTP | 请求前识别 | 提示使用 HTTPS 后端或反向代理 |
| 弹窗被拦截 | 不进入等待轮询 | 提示允许弹窗并重新点击 |
| 用户关闭弹窗 | 结束监听和定时器 | 保持未连接，可重试 |
| 用户拒绝 | 清理临时状态 | 显示“已取消连接” |
| code 过期/重复 | 不保存任何 Token | 提示重新授权 |
| localStorage 不可用 | 内存继续使用 | 技术详情提示刷新后需重连 |
| Token 401 | 清除当前后端受管 Token | 显示登录失效并提供重连 |
| 网络短暂中断 | 保留 Token，有限退避 | 自动重试后提供手动重连 |
| Base URL 改变 | 隔离旧 Token、重建 Socket | 对新服务重新检测/登录 |

## 8. 测试策略

### SDK 单元测试

- 浏览器/Node、域名/IPv4/IPv6、协议和端口推导；
- 配置冲突与非法 URL；
- storage key 隔离、损坏和降级；
- popup blocked/closed、来源/source/state 校验；
- 并发连接只允许最新流程落状态；
- 显式 Token 模式不被受管认证覆盖；
- Base URL 切换不会泄露 Token；
- 401 清理受管 Token；
- React button/panel 各连接状态渲染。

### 后端测试

- health 协议字段；
- origin 校验；
- 未登录跳转和登录后确认页；
- allow/deny；
- confirmation/code 过期、重复消费、用户/state/origin 不匹配；
- 原子消费并发测试；
- PAT 不出现在 HTML 和日志可见 URL；
- SQLite 新表与 Alembic migration。

### 集成验证

使用独立测试页面运行真实浏览器流程，验证 popup、登录、授权、PAT 兑换、REST、Socket、刷新恢复、断开连接和手动地址切换。

## 9. 预计改动范围

- `web/packages/agent-kit/src/client/`：Base URL、连接错误、AuthResource、存储和 popup 协议。
- `web/packages/agent-kit/src/react/`：Hook、按钮、面板、样式和导出。
- `web/packages/agent-kit/tests/`：客户端与 React 测试。
- `server/src/blade_agent/server/routes/sdk_auth.py`：SDK 授权 API 和 HTML。
- `server/src/blade_agent/server/sdk_authorization.py`：一次性凭据 store。
- `server/src/blade_agent/server/db_models.py`：新表。
- `server/alembic/versions/`：PostgreSQL migration。
- `tests/`：后端授权测试。
- `web/packages/agent-kit/README.md`：接入、配置、安全和排错文档。

