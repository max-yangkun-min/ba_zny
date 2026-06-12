# 技术设计：浏览器插件远程控制

## 架构概览

```mermaid
sequenceDiagram
    participant A as 智能体（沙盒）
    participant C as blade CLI
    participant S as BA server
    participant E as 浏览器插件
    participant P as 网页

    E->>S: WebSocket 连接 /api/browser/ws（API key 鉴权）
    E->>S: register（上报已有 tab 绑定）
    A->>C: blade browser click --ref ref_12
    C->>S: POST /api/browser/command {session_id, action, args}
    S->>S: 校验 session 归属 + 查绑定 tab
    S->>E: execute {id, action, tab_id, args}
    E->>P: CDP / 注入脚本执行
    E->>S: result {id, ok, data}
    S->>C: HTTP 200 {data}
    C->>A: 语义化文本输出
```

四个落点：

| 模块 | 路径 | 内容 |
|------|------|------|
| server | `server/src/blade_agent/server/browser/` | WebSocket 端点 + 连接/绑定管理 + REST 指令入口 |
| cli | `cli/internal/cmd/browser.go` | `blade browser` 命令组（10 个子命令） |
| 插件 | `browser-extension/`（仓库顶层新目录） | 从 pi-browser-agent 改造：轮询 → WebSocket 直连 |
| 技能 | `core/builtin_skills/builtin/browser-control/` | 智能体使用指南 |
| web | `web/apps/web/src/components/settings/SettingsDialog.tsx` | 「高级」区域加插件下载入口（一行链接 + 安装指引） |

host 层不改动（D-02：走 CLI → REST，不新增 ToolProvider）。

## 技术选型

### 插件 ↔ server：FastAPI 原生 WebSocket（不用 Socket.IO）

- 插件端 MV3 service worker 直接用原生 `WebSocket`，**零打包依赖**（沿用 pi-browser-agent 原生 JS 风格，无构建步骤）；若用 Socket.IO 则必须引入打包工具链
- server 端新增 FastAPI WebSocket 路由 `/api/browser/ws`，自定义 JSON 消息协议（见下），不与现有 Socket.IO 前端通道纠缠
- 鉴权：浏览器原生 `WebSocket` 不能设置自定义 `Authorization` 头；连接建立后首条 `auth` 消息携带 API key。`api_key_middleware` 只覆盖 HTTP，WebSocket 需自行校验，**鉴权逻辑抽成共享 helper**（如 `authenticate_api_key_plaintext(token) -> User`），middleware 与 WebSocket 共用，同时覆盖 legacy `sk-blade-*`（本地表）与 v2 `sk-blade-v2-*`（统一 auth layer verify/provision + 用户一致性校验），不能只查本地表
- **连接状态机**：accept → 等待 `auth`（10 秒超时）→ 验证通过回 `auth_ok` 进入消息循环。鉴权前收到任何其他消息、auth 失败、auth 超时、重复 auth 一律立即关闭连接。`?token=` 仅本地调试兜底，避免 API key 进入访问日志和 URL 历史
- service worker 休眠问题：MV3 worker 约 30 秒空闲会被回收。Chrome 116+ 中 WebSocket 收发消息会刷新 worker idle timer，因此插件用 `setInterval` 每 25 秒发送 WebSocket ping；`chrome.alarms` 只能作为断线后唤醒重连兜底，周期使用 0.5 分钟（Chrome 120+ 的最小周期），不能依赖 25 秒 alarm 保活

### 指令等待：内存 Future 表（at-most-once）

- server 维护 `command_id → asyncio.Future` 映射，REST handler 下发指令后 `await asyncio.wait_for(future, 30s)`，插件回包时 resolve
- **命令语义是 at-most-once，不做恢复**：插件断线时，该连接上所有进行中 Future 立即以 `extension_offline` 失败；server 重启后 Future 全丢，未完成命令对 CLI 表现为服务错误。`command_id` 全局唯一（uuid），Future 记录所属连接（client_id），**result 只 resolve 同一连接上的待等待命令**——断线重连后迟到的 result 直接丢弃并打日志
- **本通道假设单 ASGI 进程**（与现有 Socket.IO 内存房间模型一致）：REST 请求与 WebSocket 连接必须落在同一进程，内存 Future 表才成立。多进程横向扩展不在实验范围
- 实验阶段所有状态（插件连接、tab 绑定）放进程内存，不持久化；server 重启后插件重连时通过 `register` 消息恢复绑定

### 绑定模型：一个会话同时控制一个 tab

- 简化：每个会话最多绑定一个「当前 tab」。`blade browser open` 再次调用时，新 tab 接管绑定、旧 tab 解绑（视觉指示消失）
- 好处：CLI 所有操作类子命令无需传 tab 参数，server 按 session_id 路由即可
- 一个 tab 同时只归属一个会话；冲突时拒绝（需求 2.3）
- **多插件实例路由（需求 1.5）**：连接表为 `user_id → {client_id → connection}`，同一用户可同时挂多个插件实例，**不踢旧连接**。绑定记录为 `session_id → {client_id, tab_id}`（含反向索引 `(client_id, tab_id) → session_id`）。已绑定的操作按绑定路由到对应 client；只有 `open` 这种未绑定入口选择该用户最新连接的 client
- **绑定变更的原子规则**：任何解除/接管绑定的事件（`unbind`、`tab_closed`、`open`/`bind` 接管、连接断开）都同步取消该绑定上所有 in-flight Future（unbind 以 `stopped_by_user` 失败，接管以 `binding_changed` 失败，断线以 `extension_offline` 失败），并向被接管绑定所在的插件实例发送 `unbound` 通知（防止其重连 register 时复活旧绑定）。所有解绑入口（popup 解绑、页面停止按钮、tab 关闭）都发生在插件侧，因此插件本地状态（`chrome.storage.session`）即绑定的事实来源，`register` 重连上报直接恢复，无需版本号协商——server 侧没有独立的解绑入口，不存在旧状态覆盖新授权的问题

## 消息协议（插件 ↔ server WebSocket）

```jsonc
// 插件 → server：连接后首条，认证连接（client_id 由插件首次安装时生成并持久化）
{"type": "auth", "token": "sk-blade-...", "client_id": "ext_..."}
// server → 插件：认证结果（失败则直接关闭连接）
{"type": "auth_ok", "user": "dev"}

// 插件 → server：认证成功后，上报本地绑定（重连恢复；url/title 供 status 展示）
{"type": "register", "bindings": [{"tab_id": 5, "session_id": "sess_x", "url": "...", "title": "..."}]}

// server → 插件：下发指令
{"type": "execute", "id": "cmd_1", "action": "click", "tab_id": 5, "args": {"ref": "ref_12"}}
// action=open 无 tab_id，插件开 tab 后在 result.data.tab_id 返回，server 记录绑定

// 插件 → server：执行结果
{"type": "result", "id": "cmd_1", "ok": true, "data": {...}}
{"type": "result", "id": "cmd_1", "ok": false, "error": "element not found"}

// 插件 → server：用户在 popup 手动指派 / 解绑、tab 被关闭、停止按钮
{"type": "bind", "tab_id": 5, "session_id": "sess_x", "url": "...", "title": "..."}
// server → 插件：绑定变更通知（open 接管后让插件刷新本地状态与视觉指示；
// unbound 发往被接管绑定所在的插件实例）
{"type": "bound", "tab_id": 42, "session_id": "sess_x"}
{"type": "unbound", "tab_id": 5}
{"type": "unbind", "tab_id": 5, "reason": "stopped_by_user"}  // 停止按钮/popup 解绑；server 取消该绑定上所有 in-flight Future
{"type": "tab_closed", "tab_id": 5}

// 双向心跳
{"type": "ping"} / {"type": "pong"}
```

**action/参数与插件既有执行层的映射**（适配在插件 WebSocket 接入层做一次转换，不改动既有 `runCommand` 执行层）：

| 协议 action / 参数 | 插件执行层 |
|---|---|
| `open` | `new_tab` |
| `read` | `read_page` |
| `args.ref` | `ref_id` |
| `tab_id` | `tabId` |

停止语义：停止按钮 → 插件发 `unbind(reason=stopped_by_user)` → server 取消 Future；插件侧在长操作（导航等待、截图）前后检查本地绑定状态，已解绑则中止后续动作。

popup 列活跃会话：直接用 API key 调现有 REST `GET /api/sessions`（HTTP fetch + Bearer），不走 WebSocket。

## REST API（供 blade CLI）

| 端点 | 方法 | 说明 |
|------|------|------|
| `/api/browser/command` | POST | 统一指令入口。body: `{session_id, action, args}`。同步等待插件回包（30s 超时）。鉴权走现有 `api_key_middleware` |
| `/api/browser/status` | GET | `?session_id=`：返回插件在线状态（在线 client 列表：client_id + 连接时间）、当前会话绑定 tab（url/title 及所在 client） |
| `/api/browser/extension.zip` | GET | 插件分发（D-08）：每次请求现场打包 `browser-extension/` 目录到 `BytesIO` 返回（目录很小，不做缓存）。需登录（cookie 或 API key）。目录定位：优先固定路径 `/app/browser-extension`（release 镜像），不存在时回退到仓库根目录（本地开发，向上遍历至 `.git`） |

错误语义（HTTP 状态码 → CLI 退出码映射）：

| 场景 | HTTP | CLI 退出码 |
|------|------|-----------|
| 插件未连接 | 503 + code=`extension_offline` | 5 |
| 会话无绑定 tab | 409 + code=`no_bound_tab` | 2（引导先 open） |
| tab 归属其他会话 | 403 + code=`tab_owned_by_other` | 2 |
| 指令超时 | 504 + code=`command_timeout` | 5 |
| 用户停止 | 409 + code=`stopped_by_user` | 2 |
| 页面被关闭 | 409 + code=`tab_closed` | 2 |
| 绑定被接管 | 409 + code=`binding_changed` | 2 |

server 在下发前校验：token 用户 == session 属主（查 SessionIndex），目标 tab 绑定 == 该 session。

## server 端模块设计

```
server/src/blade_agent/server/browser/
├── __init__.py
├── manager.py    # BrowserChannelManager：连接表、绑定表、Future 表、下发/回包/超时
└── routes.py     # WebSocket 端点 + REST 端点，注册进 create_app
```

- `BrowserChannelManager` 单例挂在 app.state；连接表 `user_id → {client_id → connection}`（多实例并存，不踢旧连接），绑定表见「绑定模型」一节
- WebSocket handler：accept → auth 状态机（见技术选型）→ 消息循环（dispatch register/result/bind/unbind/tab_closed/pong）→ 断开清理（该连接的进行中 Future 全部以 `extension_offline` 失败，清除该 client 的绑定）
- 注册位置：`create_app()` 中在 `socketio.ASGIApp(sio, other_asgi_app=app)` 包装**之前** `app.include_router(...)`，不能注册到包装后的 ASGIApp 上

## CLI 端设计

`cli/internal/cmd/browser.go`，纯 noun-verb，沿用现有 client/format 基础设施：

| 子命令 | 行为 |
|--------|------|
| `blade browser open <url>` | 开新 tab 并绑定到当前会话（`BLADE_SESSION_ID`） |
| `blade browser navigate <url>` | 当前绑定 tab 跳转 |
| `blade browser screenshot [-o path]` | server 回 base64，CLI 解码写 PNG（默认 `./browser-screenshots/shot-<时间戳>.png`），stdout 输出路径 |
| `blade browser read [--filter interactive] [--max-chars N]` | accessibility tree 文本直出，截断时尾部标注 |
| `blade browser click --ref ref_12`（或 `--x --y`） | 点击 |
| `blade browser type --ref ref_12 --text "..."` | 输入 |
| `blade browser key <combo>` | 按键（如 `Enter`、`ctrl+a`） |
| `blade browser scroll [--ref ...] [--dy N]` | 滚动 |
| `blade browser wait <seconds>` | CLI 本地 sleep（上限 30s），不走网络 |
| `blade browser status` | 插件在线状态 + 绑定页面 url/title |

输出语义化文本（操作类命令返回一行结果 + 提示「用 read/screenshot 查看最新页面状态」），错误时给引导性文案（如「用户尚未连接浏览器插件，请提示用户安装并在插件中填入 API key」）。

## 插件端设计（browser-extension/）

从 pi-browser-agent `extension/` 复制改造：

| 文件 | 改动 |
|------|------|
| `manifest.json` | 保留页面控制所需的 `<all_urls>` host 权限；加 `storage`、`alarms` 权限；同时扩展 `content_security_policy.extension_pages.connect-src`，允许连接用户配置的 `http/https/ws/wss` server 地址（MV3 CSP 不能按运行时配置动态改写） |
| `background.js` | **重写通信层**：删 `pollLoop`（HTTP 轮询），改原生 WebSocket 客户端 + 心跳 + 指数退避重连 + alarms 断线唤醒兜底；**保留浏览器侧 8 个页面能力的执行层**（CDP runCommand；wait 在 CLI 端实现，原插件 wait 不再使用） |
| `accessibility-tree.js` | 原样保留 |
| `visual-indicator.js` | 基本保留；停止按钮回调改为发 `unbind` 消息 |
| `popup.html` / `popup.js` | 新增：server 地址 + API key 配置（`chrome.storage.local`）、连接状态显示、活跃会话列表（REST 拉取）、「把当前 tab 交给会话 X」、解绑按钮 |

绑定状态：`chrome.storage.session`（浏览器重启即清空，符合直觉）；连接建立后 `register` 上报。

API key 只存 `chrome.storage.local`，不传入任何 content script / 注入脚本（需求 6.4）。

## Release 构建接入（D-08）

`cicd/Dockerfile.release.dockerignore` 是白名单模式（默认 `**` 全忽略），新目录不会自动进镜像，需要两处小改动：

1. dockerignore 加放行：`!browser-extension/` + `!browser-extension/**`
2. `cicd/Dockerfile.release` 运行镜像阶段加 `COPY browser-extension /app/browser-extension`

插件是原生 JS 无构建步骤，COPY 即分发；PyArmor 加密只针对 core/host 的 Python 源码，不影响插件目录。

## 技能设计

`core/builtin_skills/builtin/browser-control/SKILL.md`：

- 触发场景：用户要求操作"我的浏览器/这个网页/帮我在某网站上……"
- 命令矩阵 + 标准操作循环：`status` 确认连接 → `open`/确认用户已指派 → `read` 或 `screenshot` 感知 → 操作 → 再感知验证
- 错误处理指引：`extension_offline` 时引导用户安装连接插件；`no_bound_tab` 时先 open 或请用户指派
- 参考现有 `core/builtin_skills/builtin/blade-cli/SKILL.md` 的格式，并在该文件命令矩阵中补一行指向 browser 命令组

## 测试策略

- **server**：pytest 覆盖 `BrowserChannelManager`（绑定/冲突/超时/断连清理/迟到回包丢弃/unbind 取消 in-flight Future/多 client 路由）、WebSocket auth 状态机（未 auth 消息、auth 超时、v1/v2 key）、REST 端点（fake WebSocket 模拟插件回包）、`extension.zip` 下载
- **cli**：go test 覆盖子命令参数解析、错误码映射、screenshot 落盘（httptest 模拟 server）
- **web**：设置页下载入口为静态链接，构建期 `pnpm typecheck` + `pnpm lint` 覆盖，不写专门测试
- **端到端**：手动验证——本地起 server + Chrome 加载插件 + 沙盒会话内跑 `blade browser open/read/click` 全链路，以及设置页下载 zip → 解压加载
- lint：`uv run ruff check`、`cd cli && make test`

## 安全考虑

- 所有指令以 API key 对应用户为边界：session 属主校验 + tab 绑定校验，server 侧双重把关（需求 6.1/6.2）
- 智能体只能控制显式绑定的 tab，无法枚举或操作用户其他 tab
- 用户随时可停：页面停止按钮 / popup 解绑 / 撤销 API key（连接即断）
- 截图等页面内容只回传给绑定会话的属主用户

## 不做的事（实验阶段明确出界）

- 不持久化绑定关系（server 重启靠插件重连恢复）
- 不支持一个会话同时控制多个 tab
- 不做插件自动更新 / 应用商店发布（分发走设置页「高级」区域的 zip 下载，见 REST API 一节）
- web 前端不加管理界面（连接状态看插件 popup 即可），只在设置页加下载入口
