# 设计：MCP App 文件打开方式（一期）

需求见 [requirements.md](requirements.md)。设计基线：main `fcfdcec0a`（v2612.0.0-beta.67 之后）。

## 背景与现状

| 能力 | 当前实现 |
| --- | --- |
| MCP App 卡片 | 工具定义声明 `_meta.ui.resourceUri`；调用成功后 Go 读取 `ui://` 资源，校验、脱敏后写入 `.resource-meta/<会话>/mcp-apps/<sourceId>.json`（`ba/internal/host/sessionmcp/apps.go`）。SDK 的 `McpAppCard` 用沙箱 iframe 和 AppBridge 渲染（`web/packages/agent-react/src/components/McpAppCard.tsx`）。 |
| 卡片内调用工具 | 浏览器 → Go 网关 → Python `/api/sessions/{id}/mcp-apps/{sourceId}/calls`（`MCPAppToolCalls`，带请求去重）→ Go 内部 `app-run` → `Dispatcher.Run`。 |
| 插件文件授权 | `sessionmcp.FileRequest{Read, Write}`；`pluginFileService.Begin` 为本次调用签发一次性 URL（`/api/plugin-files/read|write`），写入的产物落在 `plugin-output/<callID>/<name>`，**不覆盖原文件**（`ba/internal/server/plugin_files.go`）。 |
| 文件面板 | `PreviewPanel` 按 `target.type` 写死预览器，docx 走 `LazyDocxPreview`（只读）。类型由 `agent/lib/session-file-preview.ts` 按扩展名判断。 |
| 插件目录 | `/api/plugins/catalog` 由 Go 转给 Python `plugin_catalog.py`，按用户读清单的 `display_name` 和图标，不激活插件。 |
| 工作区变化 | 工具结果带 `workspace_changed` 时，SDK 投影据此刷新文件树。 |

## 不变量

| 编号 | 约定 |
| --- | --- |
| I1 | 界面仍是标准 MCP App。同一份 `ui://` 资源既能做卡片，也能做打开方式；不新增 MCP Apps 协议方法。BA 私有内容只有清单字段和文件授权元数据。 |
| I2 | 打开方式实例只能读写被打开的那一份文件。界面无法指定其他路径。 |
| I3 | 插件生效规则不变：选择某插件的打开方式，等于在本对话启用该插件（复用现有 activation）。 |
| I4 | 新增 HTTP 接口全部在 Go 处理，不经过 Python。 |
| I5 | 打开方式实例不进入聊天历史，不影响流式与历史的事件序列。 |
| I6 | 保存使用版本比对：打开后文件被改过，保存一律拒绝，不覆盖。 |
| I7 | 没有声明打开方式的插件时，文件面板的行为、首屏体积和请求不变。界面 HTML 内联在插件资源里，离线可用。 |

## 架构

```mermaid
sequenceDiagram
    participant U as 用户 / 文件面板
    participant W as Web（McpAppFrame 宿主）
    participant G as Go 网关
    participant D as sessionmcp Dispatcher
    participant P as 插件 MCP 服务器

    U->>W: 选择「用 公文校对 打开」
    W->>G: （未启用时）POST plugins/{name}:activation
    W->>G: POST file-openers:open {plugin, opener, path}
    G->>D: 准入（WebPurpose）+ resources/read ui://...
    D->>P: resources/read
    P-->>D: HTML (text/html;profile=mcp-app)
    G-->>W: {html, resourceMeta, toolNames, file, token}
    W->>W: 沙箱 iframe + AppBridge，发送 tool-input {file}
    W->>G: POST file-openers:call {token, name, arguments, file:"read"}
    G->>D: Dispatcher.Run + FileRequest{Read:[path]}
    D->>P: tools/call（_meta 带文件读取地址）
    P-->>W: 结果（经 G）
    W->>G: POST file-openers:call {token, name, arguments, file:"save"}
    G->>D: FileRequest{Write: 文件名}
    P->>G: 写入 plugin-output/<callID>/<name>
    G->>G: 比对版本 → 替换原文件
    G-->>W: 结果 + 新版本
```

## 插件清单

写在 `extensions."cn.com.bladeai.agent"` 下：

```json
"file_openers": [
  {
    "id": "proofread",
    "label": "公文校对",
    "extensions": [".docx"],
    "server": "proof",
    "resource": "ui://proof/editor"
  }
]
```

| 字段 | 规则 |
| --- | --- |
| `id` | 小写字母、数字、`-`，≤ 32 字符，插件内唯一 |
| `label` | 业务名称，非空，≤ 20 字符 |
| `extensions` | 1–16 项，小写，以 `.` 开头 |
| `server` | 必须是本插件 `mcp.json` 中的服务名 |
| `resource` | 以 `ui://` 开头 |

一个插件最多 8 项。解析放在 Go 的插件包解析处，与 `connector`、`mentions` 等扩展字段同层；不合法的项只忽略该项（需求 1.1）。Python 的 `read_plugin_display` 同步读出这一字段，`/api/plugins/catalog` 每项增加 `file_openers`。这里只是在已有的清单读取上多取一个字段，不新增网络或文件 IO。

## Go 接口

两个接口都要求会话属于当前用户，归属插件配置模块（`ba/internal/server/plugin_*.go`），并登记到公开路由清单与 [Go 入口路由边界](../../../ba/internal/server/README.md)。

### `POST /api/sessions/{session_id}/file-openers:open`

请求：`{ "plugin": "...", "opener": "proofread", "path": "公文/通知.docx" }`

处理步骤：

1. 校验 `path` 为会话内相对路径、是普通文件，并且扩展名在该打开方式声明的 `extensions` 中。
2. 用 `Dispatcher.admitted(..., ResourcePurpose)` 准入插件。插件未在本对话启用时返回 409 `插件未在本对话启用`，由 Web 先调用 activation。
3. `ReadResource` 读取界面资源，复用 `archiveApp` 里的校验逻辑（类型、≤ 2 MiB、UTF-8、按 `admitted.Sensitive` 脱敏）。把这段逻辑抽成共享函数，卡片和打开方式共用，不复制。
4. `Inspect(..., WebPurpose)` 取得界面可调用的工具名。
5. 读取文件版本：`revision = sha256(内容)` 的前 16 字节十六进制。文件上限沿用 `pluginFileLimit`。
6. 签发令牌：HMAC（使用网关已有的服务密钥）签名 `{user, session, plugin, server, opener, path, exp}`，有效期 1 小时。令牌不落盘，服务端不保存实例状态（I5）。

响应：`{ token, html, resourceMeta, appToolNames, file: { path, name, revision }, title }`

### `POST /api/sessions/{session_id}/file-openers:call`

请求：`{ token, request_id, name, arguments, file?: "read" | "save", base_revision? }`

1. 校验令牌签名、过期时间，以及用户、会话是否匹配。
2. `name` 必须在本插件对 App 可见的工具里（`toolVisibleTo(tool, WebPurpose)`）。
3. 文件授权只取自令牌里的路径（I2）：
   - `file: "read"` → `FileRequest{Read: [path]}`；在授权读取前按 open 的算法记录版本，成功响应返回 `file: {revision}`。接受记录版本与插件实际下载之间的小窗口。
   - `file: "save"` → `FileRequest{Write: basename(path)}`，并要求带 `base_revision`
   - 不带 `file` 时没有文件授权。`arguments` 里任何路径参数都不会被当作授权。
4. 经 `Dispatcher.Run(..., WebPurpose)` 调用。界面不需要卡片，所以 `Run` 里出卡片的分支对 `WebPurpose` 的调用不生效。实现时确认这一点，必要时改为由调用方选择是否出卡片。
5. 保存：调用成功且插件已写入 `plugin-output/<callID>/<name>` 后，重新计算原文件版本。
   - 等于 `base_revision`：用工作区现有的原子替换（写临时文件再 rename）把产物移到原路径，删除产物目录，返回新 `revision`。
   - 不等：返回 409 `文件在打开后被修改，请重新加载`，保留产物，并在响应里给出产物路径，用户还能找回（I6）。
6. 响应：`{ response: CallToolResult, file?: { revision } }`

请求去重：一期不做服务端去重，前端在调用进行中把按钮置为加载态。理由和 CLAUDE.md 一致：连点是引导问题，不用状态机解决。

## Web 与 SDK

### SDK（`agent-react` / `agent-client`）

- 把 `McpAppCard` 里与卡片无关的部分（CSP 注入、沙箱 iframe、AppBridge 握手、`oncalltool` / `onmessage` / 显示模式回调）抽成 `McpAppFrame`。`McpAppCard` 改为基于它组装，行为不变。
- `McpAppFrame` 的输入：`html`、`resourceMeta`、初始 `toolInput`，以及 `callTool`、`sendMessage`、`updateModelContext`（可选）这几个回调。卡片和打开方式各自注入调用方式。
- `agent-client` 的 `SessionsResource` 增加 `openFileOpener` 和 `callFileOpener`，经 `BladeClient` 发请求，带鉴权。

### 内置 Web

- `PreviewPanel` 按会话文件身份查询插件目录里的 `file_openers`：工具卡片的 `resource-file` 用 `bridgeSessionId + content`，文件树的二进制和文本目标用宿主传入的 `sessionId + key`；`key` 是会话内相对路径，不能把展示内容或下载 URL 传给打开接口。协同空间文件和应用页面预览不属于这个契约。目录已有缓存，不新增首屏请求；没有匹配项时界面不变（I7）。
- 有匹配项时显示「打开方式」切换：预览 / 各插件的 `label`。选择记在 `localStorage`，按扩展名记，读写包在 try/catch 里。
- 选择插件打开方式后：
  1. 插件未在本对话启用时，先调用 activation，失败则提示并停留在预览。
  2. 调用 `openFileOpener`，渲染 `McpAppFrame`。
  3. 握手后发送 `tool-input`：`{ arguments: { file: { path, name, revision } } }`。
- `oncalltool`：读取 `params._meta["cn.com.bladeai.agent/file"]`（`"read"` / `"save"`）决定文件授权；`save` 时附带 `baseRevision`。`latestRevision` 仅表示 open/刷新观察到的版本，用于 tool-input；`baseRevision` 只在 App 成功读取后推进，保存成功后更新为返回的新版本。未读取过时提示先加载，外部通知不能推进保存基线。
- `onmessage`：复用卡片已有的「消息放进输入框作附件」入口，附件标签用插件显示名。
- `onupdatemodelcontext`：一期返回「当前位置不支持」（需求 4.3）。
- 保存成功后调用现有 `notifyWorkspaceFilesChanged`，使文件树和其他预览失效；同版本刷新不重发 tool-input。
- 工作区变化：订阅现有的 `workspace_changed` 信号。被打开的文件可能变化时重新取版本，版本变了就重发 `tool-input`。界面自己决定提示还是重新加载。
- 新组件放进现有的重预览器懒加载定义（`preview-loaders.tsx`），不进入首屏静态依赖。

## 插件作者约定（一期）

| 场景 | 写法 |
| --- | --- |
| 声明打开方式 | `plugin.json` 的 `file_openers` |
| 读取打开的文件 | 界面 `tools/call` 时带 `_meta: {"cn.com.bladeai.agent/file": "read"}`；插件从 `_meta["cn.com.bladeai.agent/files"].read[0]` 取得下载地址和令牌，与现有文件授权一致 |
| 保存 | 带 `"save"`；插件把生成的文件上传到 `_meta[...].write` 给的地址 |
| 知道打开的是哪个文件 | 界面在 `tool-input` 的 `arguments.file` 里拿到路径、文件名和版本 |
| 交给智能体 | `ui/message`，例如「请校对 公文/通知.docx，把每处问题作为 Word 批注写回原文件」 |
| 智能体处理完后刷新 | 界面收到新的 `tool-input`（版本变化）后，再调用读取工具 |

只给界面调用的工具，声明 `_meta.ui.visibility: ["app"]`，避免模型误用。

## 验收插件

用一个最小验收插件 `docx-opener-demo`（随测试夹具提供，不作为内置插件发布）跑通整条路：

- `load_document`：读取打开的 docx，用 `python-docx` 解析成段落 JSON（只取文本与标题级别）。
- `save_document`：把段落 JSON 写回 docx，以原文件为模板保留样式，然后上传。
- 界面：段落可编辑；「交给智能体校对」按钮发送 `ui/message`；智能体把校对结果作为 Word 批注写回同一份 docx（作者「AI校对」，正文 `[高|中|低] 建议：…；原因：…`），界面重新读取后按可信度着色。界面只能读到被打开的那一份文件，所以结果放在文件本身里，不需要扩展授权；下载的 Word 里也能直接看到批注。

沙箱镜像里是否有 `python-docx` 需要在 226 上确认。如果没有，插件自带纯标准库的最小 docx 读写（docx 本质是 zip + XML）。

## 测试策略

| 层 | 内容 |
| --- | --- |
| Go 单元 | 清单解析（合法、各种非法项只忽略本项）；令牌签名、过期、跨用户和跨会话拒绝；`file` 模式只授权令牌里的路径；`arguments` 里的路径不被授权；保存时版本一致才替换、不一致返回 409 并保留产物；App 不可见的工具被拒绝。 |
| Python 单元 | `read_plugin_display` 读取 `file_openers`，非法项被忽略。 |
| 前端 | `McpAppCard` 抽取后行为不变（已有用例）；`PreviewPanel` 无打开方式时渲染不变；类型检查；生产构建确认新组件不在首屏 chunk。 |
| 226 实测 | 安装验收插件 → 打开 docx → 切换打开方式 → 编辑保存 → 下载核对内容 → 交给智能体校对 → 智能体把批注写回 docx → 界面自动刷新显示；另验证智能体改过文件后保存被拒绝。 |

## 非目标（一期）

- 扩展侧栏、嵌入式 `<blade-chat>`、PA、移动端布局（移动端继续用原有预览）。
- 在网页里所见即所得地编辑任意 Word 格式；OnlyOffice 一类的文档服务器。
- 校对质量、词库、行业规则、客户模板；这些由后续的业务插件与 Skill 承担。
- 打开方式实例的 `ui/update-model-context`、服务端请求去重、账号级默认打开方式。
- 把现有卡片的 Python 调用路径迁到 Go（另开 issue 跟踪）。
- 导航、侧栏等其他界面位置的插件挂载点。

## 风险

| 风险 | 处理 |
| --- | --- |
| 插件界面里的编辑器打包后超过 2 MiB | 一期验收插件用轻量实现；上限是否放宽等真实插件出现后再议 |
| 保存在版本比对和替换之间存在竞态窗口 | 工作区没有共享写锁，且智能体在沙盒内写文件不经过网关，网关加锁也挡不住。做法是比对后立即原子替换，接受毫秒级残留窗口，并在代码注释中写明 |
| 工作区变化信号偏粗，可能频繁重取版本 | 只在打开方式界面可见时订阅；取版本是一次读文件和哈希，文件有上限 |
