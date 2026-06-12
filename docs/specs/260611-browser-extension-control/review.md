# 对抗性设计审查：浏览器插件远程控制

## 结论

当前设计方向成立：复用 `blade CLI -> REST -> 插件 WebSocket` 的链路，避免新增 ToolProvider，是符合现有架构的低侵入方案。但设计还不能直接进入实现，原因是几个关键运行时假设没有被写实：浏览器 WebSocket 鉴权方式、MV3 service worker 保活、多插件实例路由、Future 等待表在断线/重启/多进程下的语义，以及绑定竞态。

我已直接修正 `design.md` 中三处事实性错误：

- 浏览器原生 `WebSocket` 不能设置自定义 `Authorization` 头，改为首条 `auth` 消息鉴权，`?token=` 仅本地调试兜底。
- `chrome.alarms` 低于 0.5 分钟不会按 25 秒运行，25 秒保活应依赖 WebSocket 消息刷新 worker idle timer，alarm 只做断线唤醒兜底。
- MV3 `connect-src` 不能按用户运行时配置动态改写，`manifest.json` 需要预先允许可连接的 server 协议/来源。

## 阻塞

### 1. 多插件实例模型与需求 1.5 冲突

设计写的是 `BrowserChannelManager` “按 user_id 索引插件连接，同一用户多插件实例取最新连接，旧连接收到提示后关闭”。这会破坏需求 1.5：“同一用户有多个插件实例时，server 应该以 tab 绑定关系路由指令；未绑定场景下取最新连接的实例”。

正确模型应至少是 `user_id -> client_id -> connection`，绑定表保存 `session_id -> {client_id, tab_id}` 与 `tab_id -> {client_id, session_id}`。只有 `open` 这种未绑定入口才选择该用户最新在线的 client；已绑定操作必须路由到绑定所在 client，不能关闭旧连接。

### 2. WebSocket 鉴权仍缺少可执行的连接状态机

`api_key_middleware.py` 确实只处理 HTTP `/api/` 请求，并依赖 `Authorization: Bearer sk-blade-*` 注入 `request.state.api_key_user`；WebSocket 需要自建鉴权。`design.md` 已修正不能用浏览器 WebSocket 发送 `Authorization` 头，但还缺少完整状态机：

- 连接 accept 后，server 在收到并验证 `auth` 前不得处理 `register/bind/result`。
- auth 超时、auth 失败、重复 auth、未 auth 消息都要立即关闭。
- 验证必须同时覆盖 legacy `sk-blade-*` 与 v2 `sk-blade-v2-*`，因为现有 middleware 对 v2 会走 `get_auth().verify()` 和用户一致性校验，不能只 `lookup_by_plaintext()`。
- query token 不能作为默认路径，否则 server/access log、浏览器历史、代理日志都可能记录 API key。

### 3. Future 等待表没有处理 worker 重启、断线重连和迟到回包

内存 `command_id -> Future` 对单进程实验可以接受，但当前设计没有定义几个必须行为：

- 插件 service worker 被回收时 WebSocket 会断，server 会把 Future 置为 `extension_offline`；如果 worker 很快重连并继续/重复执行同一个命令，REST 请求已经失败，迟到 result 应被识别并丢弃。
- server 重启后 Future 全丢，插件可能仍有执行中的 CDP 操作或回包。设计需要明确 command 是 at-most-once，不做恢复；重启后所有未完成命令对 CLI 表现为网络/服务错误。
- 多 worker / 多 uvicorn 进程下，REST 请求和 WebSocket 连接可能落在不同进程，内存 Future 表无法工作。设计需要明确 release 运行是单 ASGI 进程，或引入共享 channel；否则这条链路天然不可横向扩展。
- `command_id` 必须全局唯一且绑定到 `client_id/session_id/tab_id`，result 只能 resolve 同一连接上的待等待命令，不能只按 id 查全局表。

### 4. 绑定竞态没有定义原子性

设计要求一个 tab 同一时刻只归属一个 session，但 `register/bind/unbind/tab_closed/open` 都会改绑定表。缺少原子规则会导致：

- session A 正在执行命令时，用户把 tab 绑定给 session B，A 的 Future 是继续、取消还是失败不明确。
- `open` 新 tab “接管绑定、旧 tab 解绑” 与用户在 popup 同时解绑/改绑可能交错，导致视觉指示和 server 绑定不一致。
- 插件重连 `register` 上报本地绑定时，server 内存里可能已有更新的用户解绑状态；如果无版本号，旧本地状态会把已解除授权的 tab 重新授权。

建议每个绑定引入 `binding_version` 或 `bound_at`，所有命令下发时携带版本；插件执行前校验本地版本，server 收到 result 时也校验版本。解绑/停止应取消该 binding 上所有 in-flight Future。

### 5. “用户停止”只能 stop 本地轮询，尚未覆盖进行中 CDP 命令

pi-browser-agent 现有 `visual-indicator.js` 停止按钮只发 `STOP_AGENT`，`background.js` 的 `stop()` 会停止 poll loop、隐藏指示、detach debugger，但没有面向 server 的 in-flight 命令取消协议。新设计说 `unbind` 会让进行中指令以“用户已停止”失败，但需要明确：

- 停止按钮要发送 `{type:"unbind", tab_id, reason:"stopped_by_user"}` 到 server。
- manager 要取消该 tab/binding 上所有 Future。
- 插件端长操作需要检查本地 stopped/binding 状态；否则截图、导航等待、脚本执行期间点击停止只能让 server 失败，插件仍可能继续执行后续页面动作。

## 建议

### 1. 路由注册事实基本准确，但要注明 ASGI 包装边界

`server/src/blade_agent/server/app.py` 在 `create_app()` 内创建 FastAPI app、注册 REST routers，最后用 `socketio.ASGIApp(sio, other_asgi_app=app)` 包装返回。新增 FastAPI REST/WebSocket 路由应在包装前 `app.include_router(browser.router)`，不能注册到返回的 ASGIApp 上。设计目前说“注册进 create_app”方向正确，但实现任务里应写清楚插入位置。

### 2. API key 复用事实准确，但 v2 语义不能丢

`api_keys.py` 里同时有 `KEY_PREFIX = "sk-blade-"` 与 `KEY_V2_PREFIX = "sk-blade-v2-"`。CLI 沙盒环境也会注入 `BLADE_API_URL`、`BLADE_API_TOKEN`、`BLADE_SESSION_ID`，现有 `client` 会用 Bearer 头并将 401/403 映射到退出码 4。因此 REST 侧复用 middleware 是准确的。

WebSocket 侧不要只复用 `ApiKeyStore.lookup_by_plaintext()`，否则 v2 key 少了统一 auth layer verify/provision 与 user mismatch 防护。建议抽一个同包私有 helper，例如 `authenticate_api_key_plaintext(token) -> User`，供 middleware 和 WebSocket 共同调用。

### 3. 插件能力“保留 9 个工具实现”大体准确，但参数命名要统一

pi-browser-agent 现有 `background.js` 已有 `screenshot/read_page/click/type/key/navigate/new_tab/scroll/wait`，也有 `close_tab/list_tabs/activate_tab`。`accessibility-tree.js` 已支持 ref、`maxChars` 截断和截断提示；`getElementCoords()` 会把视口外元素滚动到可见。这些设计声称基本真实。

需要统一的是协议字段：现有执行层使用 `ref_id`、`tabId`、`new_tab`、`read_page`，设计的 CLI/API 使用 `ref`、`tab_id`、`open`、`read`。可以在插件 WebSocket adapter 层做一次映射，但设计应把映射表写明，避免实现时把已有执行层改散。

### 4. release 构建判断准确，但下载端点的路径解析不应依赖 `.git`

`cicd/Dockerfile.release.dockerignore` 是默认 `**` 忽略的白名单模式，新增 `browser-extension/` 不会自动进上下文；`Dockerfile.release` 当前也没有 COPY 该目录。设计中加 dockerignore 放行和 runtime `COPY browser-extension /app/browser-extension` 是必要的。

但下载端点写“目录定位方式与 `.env` 相同（向上遍历至 `.git`/安装根目录）”不适合 release 镜像，因为镜像内没有 `.git`。应优先固定 `/app/browser-extension`，本地开发再 fallback 到 repo root。

### 5. 需求覆盖总体完整，但需求 2.4、6.3、7.1/7.4 需要补测试落点

- 需求 1：连接、API key、重连、多实例都有设计落点；多实例实现模型需按阻塞项修正。
- 需求 2：open 自动绑定、手动绑定、冲突拒绝、解绑、视觉指示都有落点；tab 关闭清理有消息但缺少与 Future/版本的联动测试。
- 需求 3：命令矩阵、无绑定、离线、超时、ref 滚动、退出码都有落点。
- 需求 4：截图落盘、read 文本、截断提示都有落点。
- 需求 5：builtin skill 有落点。
- 需求 6：session 属主和 tab 绑定校验有落点；停止中断和 API key 不进 content script 有落点但需要更明确的取消语义。
- 需求 7：zip 下载和 release 包含有落点；设置页入口和安装指引只在模块表中提到，测试策略没有覆盖。

### 6. 简化机会：先去掉 `extension.zip` 的内存缓存

插件目录很小，首次请求打 zip 并缓存内存会引入缓存失效、内存占用、并发锁等额外问题。实验阶段可以每次请求临时 zip 到 `BytesIO`，或启动时生成一次到临时目录；release 镜像里的插件目录本来不可变，不需要复杂缓存。

### 7. 简化机会：绑定状态不要用 `chrome.storage.session` 做唯一事实来源

`chrome.storage.session` 适合跨 service worker 重启恢复，但不适合作为授权事实的唯一来源。用户在 server 侧解绑、API key 撤销、server 重启期间的旧状态回放，都可能让本地旧绑定重新生效。更稳的表达是：插件本地保存“希望恢复的绑定”，server 鉴权和版本校验后才承认为有效绑定。

## 吹毛求疵

### 1. CLI 输出路径默认值要贴合沙盒工作目录

`./browser-screenshots/shot-<时间戳>.png` 可用，但建议明确相对当前工作目录创建，并在失败时返回可读错误。否则智能体在非工作区目录运行时，截图位置可能不符合预期。

### 2. `wait` 的能力归属要统一文案

需求说 9 个能力全量迁移且 wait 可 CLI 本地 sleep；设计命令矩阵把 wait 放 CLI 本地实现。这没问题，但“插件保留 9 个工具实现”会让读者误以为 wait 仍走 WebSocket。建议文案改成“保留浏览器侧 8 个页面能力；wait 在 CLI 端实现，原插件 wait 可删除或保留不用”。

### 3. `status` 最好返回 client 维度

只返回“插件在线状态 + 当前绑定页面”对单实例够用；多实例下建议显示 `client_id`、浏览器名称/设备名、最后连接时间和当前绑定来源，便于用户理解为什么命令路由到某个浏览器。

## 核对过的事实来源

- API key：`server/src/blade_agent/server/api_key_middleware.py` 只覆盖 HTTP `/api/`，识别 Bearer `sk-blade-*`，v2 key 走统一 auth verify/provision；`api_keys.py` 定义 v1/v2 前缀与 SQLite store。
- 路由：`server/src/blade_agent/server/app.py` 在 FastAPI app 上注册 routers，最后返回 Socket.IO ASGI wrapper。
- CLI：`cli/internal/cmd/root.go` 已有 `BLADE_API_URL`、`BLADE_API_TOKEN`、`BLADE_SESSION_ID` 约定和退出码映射；`cli/internal/client/client.go` 用 Bearer token、30 秒超时、REST helper。
- release：`cicd/Dockerfile.release.dockerignore` 是白名单；`cicd/Dockerfile.release` 当前没有插件目录 COPY。
- 插件：`/Users/yangliu35/daily/pi-browser-agent/extension/background.js` 包含 CDP 执行层、poll loop、alarm、tab group、停止处理；`accessibility-tree.js` 包含 ref 和截断；`visual-indicator.js` 包含光标、边缘发光、停止按钮。
- Chrome 平台：Chrome 官方文档说明 Chrome 116+ WebSocket 消息可刷新 extension service worker idle timer；Chrome alarms 当前最小周期为 0.5 分钟，且可能被延迟。

---

# Codex 终审（实现完成后，read-only 代码硬审）

## 阻塞（已全部修复）

1. **open 接管时 unbound 通知发错连接**：旧绑定可能在另一个插件实例上，原实现把 `unbound` 发给了新实例，旧实例重连 register 时会复活已被接管的绑定。修复：`_send_unbound` 按旧绑定的 `client_id` 路由通知。
2. **bind 接管不取消旧绑定的 in-flight 命令**：违反 at-most-once。修复：`bind()` 对所有被接管的绑定调用 `_fail_pending`，以新错误码 `binding_changed`（HTTP 409）失败。
3. **API key 无效时插件静默重连**：违反需求 1.3。修复：插件 `onclose` 识别 1008 关闭码进入 `auth_failed` 状态，停止重连，popup 显示「API key 无效或已撤销」。

## 建议（已修复）

1. **status 缺绑定页 url/title**：插件在 bind/register/open 时上报 url/title，server 存入 Binding，status 返回，CLI 展示。
2. **executeScreenshot 异常不恢复视觉指示**：加 try/finally。

## 吹毛求疵（不修，记录）

1. accessibility-tree.js 截断提示是英文：保留 pi-browser-agent 原实现减少改动面；该文本面向智能体而非终端用户，英文不影响理解。

## 修复后回归

- `uv run pytest tests/test_browser_channel.py`：20 passed（新增接管场景测试）
- `cd cli && make test`：全绿
- node --check 全部插件 JS：通过
- `test_sandbox_port_pool` 失败为 main 上既有的环境问题（Docker 未运行），与本分支无关
