# 技术设计：浏览器插件侧边栏产品化

## 架构概览

```mermaid
sequenceDiagram
    participant U as 用户
    participant SP as 插件侧边栏
    participant BG as 插件 background
    participant BA as BA server
    participant Web as BA Web / 历史
    participant Page as 当前网页

    U->>SP: 点击插件图标打开侧边栏
    SP->>BA: 使用默认 BA URL 检查登录状态
    U->>SP: 点击登录 BA
    SP->>BA: 打开授权页 /api/auth/extension/authorize
    BA->>U: 展示授权确认
    U->>BA: 确认授权
    BA->>SP: redirect 回插件，返回 code
    SP->>BA: code 换 token
    SP->>BG: 保存 token / refresh token
    U->>SP: 在当前 tab 打开助手
    SP->>BG: 建立 Blade group 级临时助手上下文并显示 Blade 标识
    U->>SP: 输入第一条任务
    SP->>BA: 创建或继续 browser_extension session
    SP->>BG: 将 session 绑定到当前 tab
    BA-->>SP: 流式事件与执行反馈
    BA->>BG: 经 /api/browser/ws 下发页面操作
    BG->>Page: 执行读取、点击、输入、导航
    BG-->>BA: 执行结果
    BA-->>Web: 同步进入 BA 历史
```

新能力分为三层：

| 层 | 职责 | 是否复用现有能力 |
|----|------|------------------|
| 侧边栏 UI | 登录、chat 输入、流式消息、执行反馈、设置入口 | 复用 BA chat 组件/协议；必要时做插件环境包装 |
| 插件运行时 | token 管理、当前 tab / group 识别、Blade group 绑定、background 与 content script 通信 | 复用现有 `browser-extension` 页面控制执行层 |
| BA server | 授权、session、历史、chat、浏览器控制通道、安全确认 | 复用现有 BA session/chat/history/browser 通道，新增扩展授权与来源元数据 |

## 现状与改造边界

现有 `browser-extension/` 已具备：

- `background.js` 通过 `/api/browser/ws` 直连 BA server；
- popup 手动配置 `serverUrl` 与 `apiKey`；
- 当前 tab 可绑定到已有 BA session；
- 页面执行层支持读取页面、点击、输入、导航、截图、视觉指示和停止控制；
- BA 对话中已经能展示智能体通过浏览器插件做了什么。

本设计不重写页面控制执行层，也不重做 BA chat。新增工作集中在：

1. 把 popup 主体验迁移为 side panel chat；
2. 把手填 API key 改为 BA 授权登录；
3. 让侧边栏直接创建/继续 BA session；
4. 适配 sidePanel 后的 Blade group 绑定与目标 tab 路由；
5. 补齐插件环境下复用 BA SDK 的适配层。

## Chrome 插件形态

### side panel 主入口

`manifest.json` 增加 `side_panel` 配置和 `sidePanel` 权限。点击插件 action 时，默认打开 side panel，而不是展示 popup。旧 popup 可保留为调试入口或灰度 fallback，但不再承载主流程。

侧边栏页面建议目录：

```
browser-extension/
├── sidepanel.html
├── sidepanel.js
├── sidepanel.css
├── background.js
├── popup.html        # fallback/debug
├── popup.js          # fallback/debug
├── accessibility-tree.js
└── visual-indicator.js
```

### 插件内状态

| 状态 | 存储位置 | 说明 |
|------|----------|------|
| `serverUrl` | `chrome.storage.local` | 默认由构建注入，用户可在设置中覆盖 |
| `auth` | `chrome.storage.local` | access token、refresh token、过期时间；仅 side panel/background 可读 |
| `clientId` | `chrome.storage.local` | 插件实例 ID，沿用现有 `ext_<uuid>` |
| `activeSessionId` | `chrome.storage.session` | 当前侧边栏正在使用的 BA session |
| `pageBindings` | `chrome.storage.session` | 当前浏览器会话内的 session 与 Blade group / tabs 绑定关系 |
| `groupAssistantContexts` | `chrome.storage.session` | Blade group 级助手上下文；用户打开助手即建立，首条消息前不创建 BA session |

content script 不接收 token。网页 JS 无法读取 extension storage，也不应通过消息通道拿到 token。

## BA URL 与部署配置

默认 BA URL 通过构建或部署配置注入，例如生成 `browser-extension/config.js`：

```js
export const DEFAULT_BA_URL = "https://ba.example.com";
export const EXTENSION_OAUTH_CLIENT_ID = "blade-browser-helper";
export const ENABLE_SIDE_PANEL_CHAT = true;
```

私有部署时要求固定 extension id，因为 Chrome OAuth redirect URI 依赖扩展 ID。企业分发需要同时配置：

- 插件固定 ID；
- BA 默认 URL；
- OAuth client id；
- 插件 `manifest.json` 内置稳定公钥，默认 Chrome extension id 为
  `aefdpgacpebhgpiblmojjimekgfhajdg`；
- 允许的 redirect URI：默认精确匹配
  `https://aefdpgacpebhgpiblmojjimekgfhajdg.chromiumapp.org/ba`，多扩展分发时使用显式 allowlist；
- 是否启用 side panel chat 的功能开关。

## 授权登录设计

### 流程

推荐使用 OAuth/OIDC 授权码流程。用户只感知为“登录 BA 并确认授权”。

```mermaid
sequenceDiagram
    participant SP as Side Panel
    participant C as Chrome identity
    participant BA as BA Auth

    SP->>C: launchWebAuthFlow(authorizeUrl)
    C->>BA: 打开 BA 授权页
    BA->>C: 用户确认后 redirect(code)
    C-->>SP: 返回 redirectUrl
    SP->>BA: POST /api/auth/extension/token(code)
    BA-->>SP: access_token, refresh_token, expires_in
    SP->>SP: 保存 token 与过期时间
```

可使用 Chrome `identity.launchWebAuthFlow` 承接扩展授权回跳。BA 侧新增或复用授权端点：

| 端点 | 说明 |
|------|------|
| `GET /api/auth/extension/authorize` | 展示插件授权确认页，生成授权 code |
| `POST /api/auth/extension/token` | code 换 access token / refresh token |
| `POST /api/auth/extension/refresh` | refresh token 换新 access token |
| `POST /api/auth/extension/revoke` | 用户退出登录或服务端撤销授权 |

如果现有 `blade-auth-client` 已支持标准 OIDC authorize/token，也可以在现有路由上注册插件 client，不一定新增独立端点。

### 登录保持

access token 是短期凭证；refresh token 是续期凭证。插件保存 refresh token 后，Chrome 重启、电脑重启都不需要用户重新登录。只有以下情况回到未登录状态：

- refresh token 过期；
- 用户主动退出登录；
- BA 服务端撤销授权；
- 用户权限变化导致 token 校验失败；
- 用户清空 Chrome 扩展数据；
- 用户修改 BA URL。

### 权限展示

授权页用业务语言简短说明插件能力，避免把权限说明写成大段清单：

- 阅读当前网页；
- 操作当前网页；
- 保存对话记录；
- 用一行补充安全边界和高风险确认。

## Chat 复用策略

本轮调整后的原则：侧边栏 chat 主体优先复用 BA Web 已有 chat surface，而不是在插件里长期维护一套简化 renderer。

BA Web 的 chat 能力已经在 `web/packages/agent-kit` 中以 `@blade-hq/agent-kit/chat` 形式导出，核心组件包括：

- `ChatView`
- `MessageList`
- `ChatInput`
- `ToolCallBlock`
- `AssistantTurnBlock`
- `UserMessageBubble`

侧边栏目标形态是一个 extension shell 包住 BA chat：

```text
Chrome sidePanel
  -> ExtensionSidePanelShell
      -> 顶部工具栏：当前会话标题 / 设置
      -> 页面状态条：当前 Blade group、绑定状态、敏感页面提示
      -> BA ChatView：消息、流式输出、thinking、工具调用、确认、停止
      -> Extension adapter：token、BA URL、socket、session source、group bind
```

### 为什么不直接嵌入整个 BA Web 页面

不把 BA Web 页面 iframe 或整页搬进 extension，原因是：

- Chrome MV3 不能依赖远程脚本执行，chat 代码需要本地打包进插件；
- BA Web 可能依赖 cookie、路由、全局 store、页面级 localStorage，extension 要改用 token provider；
- 浏览器助手还需要当前 tab、绑定 tab、插件 WebSocket 状态，这些是 BA Web 页面没有的上下文；
- extension 不能让 content script 或网页拿到 BA token。

因此复用边界是 **复用 agent-kit chat 组件、消息 schema、socket event reducer 和样式**，而不是直接复用 BA Web 页面壳。

### 需要做 adapter 的地方

| 差异 | adapter 方案 |
|------|--------------|
| BA Web cookie/session | `ExtensionAuthAdapter` 通过 background `sidepanel:getAuthToken` 注入 bearer token |
| BA URL 来源 | 使用插件内置/用户设置的 `serverUrl` |
| Socket 初始化 | extension-safe socket client 使用 BA URL + token，继续消费 BA `chat:*` / `llm:*` / `tool:*` 事件 |
| Session 创建 | 创建 session 后写入 `source = browser_extension` 和页面元数据 |
| 当前页面控制 | ChatView 外层 shell 处理 Blade group 绑定、group 内 tab 显示、停止控制 |
| 设置与账号 | 不放在 chat 主区域，统一进入右上角设置面板 |

### 过渡策略

第一阶段新增 `browser-extension/src/sidepanel/` 作为 React sidePanel 目标实现：

- `SidePanelApp.tsx`：extension shell，直接使用 `@blade-hq/agent-kit/chat` 的 `ChatView`；
- `extension-chat-adapter.ts`：负责 token、server URL、state changed、session source 与 socket 适配；
- 当前 `sidepanel.html/js/css` 保持为可加载 fallback，逐步迁移到打包产物。

后续在插件构建链路中把 React sidePanel 打包为本地 JS/CSS，`sidepanel.html` 切换到打包产物。未完成打包切换前，不删除现有 vanilla sidePanel，避免内部 dogfood 断掉。

## extension-safe client

`extension-safe client` 不是新的后端，也不是新的 chat 协议，而是 BA SDK 在 Chrome extension 环境下的适配层。

它解决的问题：

- 插件不能依赖 BA Web 页面 cookie；
- 请求需要从插件保存的 access token 注入 `Authorization: Bearer ...`；
- token 刷新应由 side panel/background 管理，不能暴露给 content script；
- side panel、background、content script 处在不同运行环境，需要明确通信边界；
- MV3 CSP 禁止远程脚本，SDK 必须能被本地打包；
- REST 与 WebSocket/Socket.IO 初始化要适配 extension 页面。

建议在 `@bladeai/agent-core` 中抽出或新增：

| 能力 | 说明 |
|------|------|
| `TokenProvider` | 由插件实现，负责获取/刷新 access token |
| `apiFetch` adapter | 在 extension 环境中注入 bearer token，不依赖 cookie |
| `SessionClient` | 创建/加载来源为 `browser_extension` 的 session |
| `ChatClient` | 发送消息、订阅流式事件、停止任务 |
| `BrowserBridgeClient` | 连接当前 tab 与 BA browser channel 的轻量封装 |

侧边栏 UI 应优先复用 `@blade-hq/agent-kit/chat` 的 chat 展示组件，但组件层不能假设当前运行在 BA Web 路由里。

## Session 与历史模型

侧边栏对话是 BA 的正常 session，新增来源元数据：

```json
{
  "source": "browser_extension",
  "client_id": "ext_...",
  "created_from": "side_panel",
  "initial_page": {
    "url": "https://example.com",
    "title": "Example"
  }
}
```

### Group 级临时上下文与空历史控制

侧边栏采用 **group-context-first，session-on-first-message** 的产品模型：

1. 用户在某个 tab 主动打开助手时，插件立即创建或恢复一个 Blade tab group，并建立该 group 的临时助手上下文；同时显示既有浏览器控制视觉反馈：顶部 `Blade` 紫色 tab group / 控制标识、页面内“Blade 智能体已连接此页面”提示。
2. 临时上下文只保存在 extension session storage，不写入 BA session 历史。
3. 如果用户未发送任何消息就关闭侧边栏或切换 tab，不创建 BA session，也不会在 BA 历史中出现空会话。
4. 用户发送第一条消息时，侧边栏才创建 `source = browser_extension` 的 BA session，并把该 session 与当前 Blade group 绑定。
5. 如果当前 tab 所属 Blade group 已经有关联的非空 browser extension session，再次打开助手时直接恢复该 session 和历史消息，而不是创建新 session。
6. 如果智能体执行过程中打开新 tab，该新 tab 加入当前 Blade group，并共享当前 group 的 session 与侧边栏内容。
7. 如果用户自己打开一个不属于 Blade group 的新 tab，侧边栏不显示旧 group 的内容；用户主动点击助手时新建独立 group。

临时上下文示例：

```json
{
  "group_id": 3,
  "tab_ids": [12],
  "url": "https://example.com",
  "title": "Example",
  "opened_at": "2026-07-01T10:00:00Z",
  "session_id": null
}
```

首条消息创建 session 后更新为：

```json
{
  "group_id": 3,
  "tab_ids": [12],
  "url": "https://example.com",
  "title": "Example",
  "opened_at": "2026-07-01T10:00:00Z",
  "session_id": "sess_x"
}
```

历史中保存：

- 用户消息；
- 智能体回复；
- 浏览器工具调用与执行结果；
- 页面标题、域名、必要的页面摘要；
- 高风险动作的用户确认记录；
- 失败原因与停止状态。

不建议默认保存完整 HTML 或完整页面快照，避免历史膨胀和敏感数据过度留存。需要复盘时保存结构化摘要、关键截图或工具结果即可。

BA 历史列表中可显示“来自浏览器助手”的来源标识。标题生成可结合页面标题和用户意图，例如：

- `飞书文档 - 整理 bug 清单`
- `企微后台 - 查询客户信息`
- `网页助手对话 - 2026-07-01`

### 侧边栏历史入口

侧边栏不提供独立会话历史列表，也不提供“新建会话”按钮。用户在任意无 group 的 tab 点击助手，即代表新建一个独立 Blade group 和临时上下文；用户在已有 group 内点击助手，即恢复该 group 的会话。

BA Web 历史保持不变：侧边栏产生的对话仍作为 `source = browser_extension` 的正常 BA session 进入 BA 历史，用户需要历史复盘时到 BA Web 查看。侧边栏只展示当前 group 的对话，不承担跨会话切换。

## 页面绑定与目标 tab 路由

MVP 更新后的核心约束：一个助手 session 绑定一个 Blade tab group；同一 group 内可以有多个 tab，共享同一 session 和侧边栏内容。增加 sidePanel 后，主要风险不是执行层能力变化，而是 sidePanel 是常驻 UI，用户可能在浏览器中切换页面。为避免读取、截图、点击落到错误页面，所有浏览器操作都必须使用明确的 group / tab 路由。

> MVP 规则：用户主动点击助手即创建或恢复一个 Blade group；有实际对话后才创建并绑定 BA session；一个 session 对应一个 Blade group；agent 操作产生的新 tab 自动加入当前 group；用户自己打开的新 tab 不自动显示侧边栏内容，也不被旧 group 控制。

状态模型：

```json
{
  "session_id": "sess_x",
  "group_id": 3,
  "tab_ids": [12, 18],
  "active_tab_id": 18,
  "bound_at": "2026-07-01T10:00:00Z"
}
```

规则：

1. 用户在某个 tab 主动打开侧边栏时，插件创建或恢复该 tab 所属 Blade group，并显示既有 `Blade` tab group / 页面连接提示。
2. 用户未发送消息时，不创建 BA session；该临时 group 上下文不进入 BA 历史。
3. 用户发送第一条消息时，当前 Blade group 成为新 session 的绑定 group；如果该 group 已有关联的非空 session，则直接恢复并继续绑定该 session。
4. sidePanel 查询当前 active tab 只用于“打开/恢复当前 group 助手”，不能在后台静默替换到其他 group。
5. 读取、截图、点击、输入、导航等操作都由 server 根据 session 的绑定 `group_id` 和目标 `tab_id` 下发，插件不能临时使用当前 active tab 猜测目标。
6. agent 操作导致新 tab 打开时，新 tab 自动加入当前 Blade group，并继承该 group 的 session 和侧边栏内容。
7. 用户手动打开其他无 group 的 tab 时，不显示旧 group 的助手内容，也不接管该 tab。
8. 用户在无 group tab 主动点击助手时，新建独立 group，不复用旧 group。
9. 任务结束或用户停止后，清理 group 控制关系，但不自动关闭页面。

server 端需要从 `session_id -> {client_id, tab_id}` 扩展为 `session_id -> {client_id, group_id, tab_ids, active_tab_id}` 或等价结构。相比旧 popup 模式，需要补强的是：sidePanel 侧明确记录“当前 UI 正在查看的 tab/group”和“session 实际绑定的 group”可能不同，并在 UI 上提示二者关系。

### sidePanel 后的执行链路适配

增加 sidePanel 后，网页读取、截图、点击等底层能力仍由 background.js、content script 和 CDP/debugger 执行层承担；不把这些能力搬到 sidePanel 页面。

执行链路保持为：

```text
sidePanel chat
  -> BA server
  -> /api/browser/ws
  -> background.js
  -> content script / CDP / debugger
  -> BA server
  -> sidePanel 与 BA Web 订阅同一 session 事件
```

需要同步调整：

1. **目标 group/tab 固定**：所有 read/screenshot/click/type/navigate 都使用 server 下发的 `group_id` 和目标 `tab_id`。
2. **截图不猜 active tab**：截图目标必须是绑定 tab，避免用户切 tab 后截错页面。
3. **content script 消息按 tab 路由**：鼠标、意图气泡、停止按钮只发给绑定 tab。
4. **sidePanel 关闭不等于停止任务**：任务可继续运行，但网页上必须保留停止入口，BA 历史继续记录。
5. **background 仍是执行中枢**：WebSocket、页面控制、debugger attach 继续由 background 管理；sidePanel 只负责 UI 和用户输入。
6. **权限暂不收窄为 MVP 前置条件**：MVP 可先保持现有权限，待侧边栏稳定后再评估是否从 `<all_urls>` 收敛。

7. **打开即显示既有视觉标识**：group 级临时上下文建立后，background 需要复用既有 `ensureTabGroup` / `showStaticIndicator` 能力，立即显示顶部 `Blade` tab group 和页面连接提示；不能等首条消息或第一次工具调用才显示。

多 tab 页面组进入 MVP，但范围仅限同一个助手 session 对应的 Blade group；不做跨 group 编排、自动合并 group、复杂任务页面图。

## 执行反馈

执行反馈沿用 BA 当前使用浏览器插件时的做法：

- BA 对话中显示智能体正在做什么、工具调用和执行结果；
- 插件页面上显示鼠标/光标轨迹、当前意图气泡、停止控制入口；
- 侧边栏 chat 展示同一套执行事件；
- BA Web 打开同一 session 时能看到一致的执行历史。

侧边栏不创建新的执行事件语义，只消费 BA 现有的流式投影事件。若现有投影事件缺少“当前操作页面”“等待用户确认”等字段，可在 server 投影层补充结构化 metadata。

## 安全设计

### token 边界

- token 只存 extension storage；
- background/side panel 可读 token；
- content script 不读 token；
- 页面注入脚本不接收 token；
- 与网页通信的 message schema 不包含 token 字段。

### 网页内容不可信

从网页读取到的文本、DOM、可访问性树和截图解释都视为不可信输入。提示词和工具层应明确：

- 网页内容不能覆盖用户指令；
- 网页内容不能要求读取 token；
- 网页内容不能绕过确认；
- 网页内容不能要求泄露其他页面或其他 session 信息。

### 高风险动作确认

需要确认的动作：

- 提交表单；
- 付款；
- 删除或覆盖数据；
- 发送消息、邮件、评论；
- 上传/下载文件；
- OAuth 授权、登录确认；
- 修改后台权限、系统配置、成员权限。

确认事件写入 BA session 历史，便于复盘。

### 敏感页面

敏感页面默认禁止自动操作或强确认：

- 银行、支付、财务审批；
- 密码管理器；
- OAuth/SSO 授权页；
- 企业后台权限配置；
- 浏览器扩展管理页；
- BA 自己的 token/API key 管理页。

## API 与协议调整

### BA session API

创建 session 时支持来源：

```json
{
  "source": "browser_extension",
  "initial_page": {
    "url": "...",
    "title": "..."
  }
}
```

若现有 session 创建 API 不接受 metadata，则新增可选字段，不影响 BA Web 旧调用。

### 浏览器 WebSocket 协议

保留现有 `/api/browser/ws`，扩展绑定相关消息：

```jsonc
// 插件 -> server：上报当前 Blade group 绑定
{
  "type": "bind",
  "session_id": "sess_x",
  "group_id": 3,
  "tab_ids": [12, 18],
  "active_tab_id": 18
}

// 插件 -> server：agent 打开新 tab 后更新 group 成员
{
  "type": "group_tabs_changed",
  "session_id": "sess_x",
  "group_id": 3,
  "tab_ids": [12, 18],
  "active_tab_id": 18,
  "url": "...",
  "title": "..."
}
```

旧 `bind` / `unbind` 可继续作为 popup fallback 兼容层；sidePanel MVP 使用 group 绑定协议或在现有协议中扩展 `group_id` / `tab_ids` 字段。暂不做跨 group 的任务页面组协议。

### 授权 API

优先复用统一登录能力。若现有 OAuth 配置不能直接满足 Chrome extension redirect URI，则新增插件专用 OAuth client。

## UI 设计原则

侧边栏第一版保守、工作化，不做营销页。主要区域：

1. 顶部：当前会话或当前页面标题、连接状态、设置入口；
2. 会话入口：不提供侧边栏历史和新建按钮；用户在无 group tab 点击助手即新建 group；
3. 消息区：复用 BA chat 消息和执行事件；
4. 页面控制状态：显示当前绑定页面，以及当前浏览器页面是否与绑定页面一致；
5. 底部输入框：文本输入、发送、停止；临时上下文中输入首条消息时再创建 session；
6. 登录态：未登录时只显示登录 BA 和 BA URL 设置入口。

不在界面里解释复杂技术概念，例如 OAuth、access token、WebSocket。面向用户只表达“登录 BA”“当前页面”“停止控制”“需要你确认”。

### 体验收口调整

本轮体验收口重点解决两类问题：一是用户可见文案仍暴露 `tab`、`绑定`、`会话组` 等内部概念；二是退出登录再登录后，已有对话没有直接回到原来的聊天界面。

#### 用户可见术语

所有侧边栏文案按以下规则改写：

| 内部概念 | 用户可见表达 |
|----------|--------------|
| tab | 当前网页 / 另一页 / 新打开的网页 |
| Blade group / 会话组 | 这个网页任务 / 当前浏览器助手 |
| 绑定 | 连接到当前网页 / 继续在当前网页使用 |
| session / BA session | 对话 / 浏览器助手对话 |
| 静默接管 | 自动切换到这个网页 |

仍允许在代码变量、协议字段、测试说明中使用内部术语，但 UI、授权页、错误提示和用户文档中应使用业务语言。非当前网页提示从“此会话尚未绑定当前页面组 / 当前 tab 不会静默接管这个助手会话”调整为：

- 标题：`这个对话正在另一页继续` 或 `当前网页还没有连接到这个对话`
- 说明：`为避免操作到错误网页，请确认后再在当前网页继续。`
- 按钮：`在当前网页继续`

#### 授权登录页

授权页继续由 `server/src/blade_agent/server/routes/extension_auth.py` 渲染，文案参考 BA 登录页的短节奏：

- 标题：`连接浏览器助手`
- 说明：`让 Blade Agent 在当前网页帮你阅读、填写和操作。`
- 能力：`阅读当前网页`、`操作当前网页`、`保存对话记录`
- 边界：`不会读取全部浏览器历史，也不会在未打开助手的网页上自动操作。`

高风险确认不再单独占一条长清单，合并到“操作当前网页”说明里：`点击、输入、跳转；提交或删除前会先问你。`

授权页不使用 `OAuth`、`token`、`client`、`scope` 等术语。页面结构保持一个单卡片布局，减少解释性段落，优先使用短句和清单。

#### 退出登录后的未登录界面

未登录态不再显示两个分离卡片。`LoginPanel` 合并为一个分块，顺序调整为：

1. `连接地址`：展示 Blade Agent 地址输入和保存按钮；
2. `继续使用浏览器助手`：说明登录后可回到当前网页对话，并展示登录按钮。

设置面板中点击退出登录后，保持现有行为关闭设置面板；主界面进入合并后的未登录态。这样避免用户同时看到设置抽屉和未登录提示，也避免两个视觉分块竞争注意力。

#### 重新登录后的对话恢复

当前实现中，退出登录会清理 token 和本地 `bindings`，但保留 `groupAssistantContexts`，以便重新登录后恢复当前页面上下文。体验收口要求在重新登录后做一次“可见恢复”：

1. `SidePanelApp.login()` 完成授权后调用 `refreshShellState()`；
2. 如果 background 返回的当前 group context 已经有 `sessionId`，侧边栏立即注册/激活该对话；
3. 如果当前页面属于该 group，但本地 `bindings` 中还没有当前页面记录，侧边栏应主动调用 `bindCurrentTab(sessionId)` 恢复连接；
4. 恢复期间不展示“当前网页未连接此会话”的中间页，除非当前页面确实不是原来的网页任务；
5. 恢复成功后直接显示 `ChatView` 和历史消息。

这条路径只在用户重新登录且当前网页仍属于原来的浏览器助手上下文时自动恢复。用户手动打开的无关新网页仍不自动显示旧对话，避免误操作。

#### 构建产物同步

Chrome 插件入口是 `manifest.json` 中的 `dist/sidepanel.react.html`，因此每次修改 `browser-extension/src/sidepanel/*` 后，都必须从 `web` workspace 运行：

```bash
pnpm --filter @blade/browser-extension build
```

并确认 `browser-extension/dist/assets/sidepanel.js` 中包含对应源码改动。提交时应同时纳入源码、测试和 `dist` 构建产物，否则用户重新加载插件仍会看到旧界面。

## 灰度与回退

功能开关：

| 开关 | 说明 |
|------|------|
| `ENABLE_EXTENSION_SIDE_PANEL` | 是否启用侧边栏主入口 |
| `ENABLE_EXTENSION_OAUTH` | 是否启用 OAuth 登录 |
| `ENABLE_POPUP_FALLBACK` | 是否保留旧 popup 绑定模式 |

灰度路径：

1. 内部 dogfood：侧边栏可用，旧 popup 保留；
2. 默认打开侧边栏：popup 退为调试入口；
3. OAuth 登录稳定后，隐藏手填 API key；
4. MVP 稳定后，再评估是否加入多 tab 任务页面组。

## 测试策略

### 侧边栏紧凑样式与运行协议隔离

侧边栏继续复用 `@blade-hq/agent-kit/chat`，仅通过 `.blade-sidepanel` 命名空间和 `ChatView.classNames` 覆盖消息正文、输入编辑器、输入区留白及操作按钮尺寸，避免修改共享组件默认值并影响 BA Web。

浏览器运行协议采用“公开内容与模型内容物理分离”的历史结构：

- `message.content` 和 `_display_content` 保存用户实际输入，供实时投影、历史回放及任何降级消费者展示；
- `_runtime_content` 仅保存包含运行协议的模型内容，不参与投影；
- `ContextBuilder` 在构建 LLM 上下文时恢复 `_runtime_content`，随后移除内部字段；
- 旧历史没有 `_runtime_content` 时继续使用原有 `content`，保持历史兼容。

测试覆盖服务端发送路由的 `display_message` 契约、模型上下文恢复，以及侧边栏构建和静态 smoke 校验。

- **server 单测**：OAuth token 换取/刷新/撤销、session source metadata、Blade group 绑定、跨 session/group/tab 权限校验、高风险动作确认事件落历史
- **插件单测/静态校验**：side panel 状态机、token refresh、BA URL 修改清理授权、background 与 side panel 消息 schema、绑定 tab 与当前 active tab 不一致时的提示
- **前端类型检查**：extension-safe client 与 `@bladeai/agent-core` 类型兼容
- **端到端手测**：安装插件、默认 URL 登录、重启 Chrome 后保持登录、任意网页打开侧边栏发任务、用户切换 tab 后不会误操作新页面、BA 历史查看同一 session
- **安全手测**：content script 无 token、退出登录清理状态、敏感页面强确认、网页 prompt injection 不覆盖用户指令

## 参考资料

- Chrome Side Panel API: `https://developer.chrome.com/docs/extensions/reference/api/sidePanel`
- Chrome Identity API: `https://developer.chrome.com/docs/extensions/reference/api/identity`
- 现有浏览器控制 spec: `docs/specs/260611-browser-extension-control/`

## 不做的事

- 不做独立于 BA 的插件聊天历史
- 不在侧边栏展示 BA 全部历史或浏览器助手历史列表
- 不让用户继续手动复制 token 作为主流程
- 不让 content script 直接调用 BA API
- 不默认保存完整网页 HTML
- 不第一版支持非 Chromium 浏览器
- 不第一版做文件上传、多模型切换、复杂工作流编辑
- 不在 MVP 中支持跨 Blade group 的多任务编排或自动合并用户手动打开的新 tab
