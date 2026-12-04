# @blade-hq/agent-client

百变包的记录 API 与隔离页面桥见 [Pack pages](docs/pack-pages.md)。

Blade Agent 的框架无关客户端。浏览器和 Node.js 都能用；用 Vue、Svelte 或自建 UI 的团队直接用这个包，React 团队一般用上层的 `@blade-hq/agent-react`。

它做三件事：

1. **实时会话**（`AgentSession`）：把 Socket.IO 协议、历史加载、流式合流、断线重连全部封装掉，你只面对"状态快照 + 动作 + 事件"。
2. **登录**：`client.auth.login()` 弹窗授权，用户点一下"许可授权"就拿到访问令牌，不用手工复制粘贴。
3. **REST**：类型化会话和模型目录（`client.sessions.*`、`client.models.list()`）。其他长尾接口对照 Swagger 用原生 `fetch` + `client.token` 调用。

```bash
npm install @blade-hq/agent-client
```

TypeScript 消费者需要开发依赖 `@types/node`：底层 arktype 的声明使用 Node `buffer.File` 类型。若显式配置 `compilerOptions.types`，需包含 `node`；这是类型检查环境要求，浏览器运行时不因此依赖 Node。React 使用者还需对应版本的 `@types/react` / `@types/react-dom`。

默认装到的是当前长期支持版（LTS），厂内离线交付按它开发。要跟两周一发的公网版本，改用 `@next`。

最稳妥的做法是先读目标 Server 的 `GET /api/version`，按返回的版本号在 `package.json` 里钉死——NPM 的 `latest` 不一定和目标环境跑的版本一致。

## 快速开始

```html
<button id="login">登录 Blade</button>
```

```ts
import { BladeClient, getTextContent } from "@blade-hq/agent-client"

const client = new BladeClient({ baseUrl: "https://blade.example.com" })

// 登录必须由用户点击触发：浏览器会拦截非用户操作弹出的窗口
document.querySelector("#login")!.addEventListener("click", async () => {
  await client.auth.login()

  const chat = await client.sessions.create()
  chat.subscribe(() => {
    const { messages, isStreaming } = chat.getState()
    // 换成你自己的渲染。content 可能是字符串也可能是内容块数组（多模态消息），
    // 用 getTextContent 两种都能处理，不要自己写 typeof 判断
    console.log(messages.map((m) => getTextContent(m.content)), isStreaming)
  })
  await chat.send("帮我分析一下这份数据")
})
```

Node.js / 自动化脚本用 token（PAT 在 Blade 设置页创建）：

```ts
const client = new BladeClient({
  baseUrl: "https://blade.example.com",
  token: process.env.BLADE_TOKEN,
})
```

## BladeClient

### 构造

```ts
new BladeClient({
  baseUrl: "https://blade.example.com", // 后端地址；同域部署可传 ""
  token: "sk-blade-xxx",                // 可选：PAT。不传则用 cookie 或 login()
  tokenStorage: "local",                // 可选：login() 的令牌存哪（"local" 默认 / "memory"）
})
```

高级宿主可通过 `BladeClientOptions.commandTransport(event, payload, send)` 接管带回执的命令传输，例如浏览器插件让后台持有发送请求，面板关闭后仍能等待请求结束并停止任务。返回原始服务端 ack，失败时抛错；不接管的命令调用 `send()` 使用默认 Socket.IO。事件订阅仍使用原 socket。`client.requestCommand(event, payload, timeoutMs)` 是同一通道的低层入口，普通应用继续使用类型化的 `AgentSession` 方法。

SDK 会固定订阅普通聊天所需的完整实时事件。产品内置 Web 的精简/开发者展示模式不属于
公共 SDK 契约，也没有对应的构造参数或 Socket.IO 字段。

> **`baseUrl` 填哪个地址？** 必须是 Blade Agent 后端的地址（形如 `http://<主机>:8020`），只要域名和端口、不带路径。
> 注意别填成你平时打开的 Blade OS 地址（同主机的 `:80`）—— 那是另一套接口，SDK 连不上。

### 主账号管理子账号

服务端可以使用主账号的 `client.auth.subaccounts()` 列出子账号，使用
`createSubaccount(name, requestId)` 创建。`requestId` 使用 UUID，同一次创建的
重试保持原值，防止响应丢失后重复建号。

`subaccountCredential(id)` 由 OAuth 核验父子关系后返回子账号凭据，仅供服务端
保存和使用，不放进浏览器状态。用返回的凭据创建 `BladeClient`，再通过
`auth.getMe()` 取得 BA 本地用户 ID；OAuth 子账号 ID 与 BA 用户 ID 不属于同一
命名空间。子账号共用主账号余额，但其会话、记忆和机器人连接仍使用自身身份。

### 登录相关

```ts
await client.auth.login()      // 弹窗授权登录，成功后 REST 与实时连接立即生效
client.auth.logoutToken()      // 清除 login() 存的令牌
client.setToken("sk-blade-x")  // 手动热挂载令牌（null 表示清除）
client.hasToken()              // 是否持有令牌
client.token                   // 当前令牌（长尾接口自行调用时填进 Authorization 头）
await client.auth.getMe()      // 当前用户信息（未登录时抛 401）
await client.auth.getProviders() // 服务端支持的登录方式
```

`login()` 失败时的错误都带中文原因：弹窗被拦截、窗口被关闭、超时。

令牌要留在自己的服务端时，浏览器只把授权回调拿到的一次性 code 交给后端，由后端换：

```ts
// ExchangeCodeParams -> ExchangeCodeResult
const { access_token } = await client.auth.exchangeCode({ code, state, clientOrigin })
```

`clientOrigin` 要和发起授权时用的 origin 一致；服务端调用会自动补 `Origin` 头。

## 会话：client.sessions

### 实时对话（推荐入口）

```ts
// 连接已有会话
const chat = await client.sessions.connect("会话id")

// 或：创建新会话并直接连接
const newChat = await client.sessions.create()
const configured = await client.sessions.create({ intent: "数据分析", model: "gpt-4o" })
```

两者都返回 [`AgentSession`](#agentsession)。

SDK 创建的会话默认归接入应用（`initiator: "sdk"`），运行事件仍由 SDK 交付，提醒展示和点击导航由接入应用自行处理，BA 内置 Web 不弹出这些会话的完成或等待回复提醒。内置 Web 创建入口显式使用 `initiator: "ui"`；此字段表示应用归属，与 headless 执行模式无关。

创建请求省略默认的 `sdk` 值，由服务端采用默认归属；显式 `ui` 仍会发送。这样默认创建不会因旧服务端尚未定义 `initiator` 而返回 422。接入时仍须按服务端 `/api/version` 返回的 `version` 安装配套 SDK，其他新功能参数不保证适用于旧服务端。

### 声明完整会话

自定义 Solution、Skill 和模型无需手写上传步骤：

```ts
const chat = await client.sessions.create({
  solution: {
    role: "resume-writer",
    files: [
      { path: "solution.yaml", content: solutionYaml },
      { path: "roles/resume-writer/role.yaml", content: roleYaml },
      { path: "roles/resume-writer/AGENTS.md.j2", content: rolePrompt },
    ],
  },
  skills: [{
    name: "my/resume",
    files: [{ path: "SKILL.md", content: "# 简历制作" }],
  }],
  config: { model: "qwen3.5-122b-int4" },
})
```

Solution 和 Skill 都声明为 `{ path, content }[]` 文本文件；SDK 负责准备资源、创建会话和安装 Skill，成功返回时 `chat` 已可使用。已有 Solution 改传 `solution: { id, role }`。模型值是 Server 模型目录中的 ID，LLM 地址与密钥应由 Server 管理。

`SkillDefinition.files` 使用 `SkillFile[]`：文本文件仍填写 `path` 和 `content`；二进制文件将内容编码为 base64，并设置 `encoding: "base64"`。自带可执行文件另设 `executable: true`。这两个可选字段适用于沙盒会话，不扩展 Solution 的 `TextFile` 格式。

> **`sessionId` 从哪来？** 三种，按需选：
> 1. **不用管它** —— 首次接入最省事：`client.sessions.create()` 直接建一个新会话，用不着 ID。React 的 `<ChatView />` 不传 `sessionId` 也一样。
> 2. **自己建、自己存**：`const { session_id } = await client.sessions.createSessionWithRequest({ intent: "季度报表分析" })`。把返回的 `session_id`（后端是蛇形命名）存进你的数据库或 URL，用户下次进来传给 `connect(sessionId)`（前端参数是驼峰），就能接着上次的对话。
> 3. **列出用户已有的**：`await client.sessions.listSessions()`，让用户自己挑。

### 会话管理（REST）

```ts
await client.sessions.listSessions()                  // 会话列表
await client.sessions.searchOwnedContent({ q: "项目报告" }) // 搜索自己的对话和文件名
await client.sessions.getSession(id)                  // 会话详情
await client.sessions.updateSession(id, { intent: "新标题" })
await client.sessions.deleteSession(id)
await client.sessions.getSessionTurns(id)             // 历史消息（投影格式，与实时流同构）
const history = await client.sessions.getSessionHistoryPage(id, { offset: 0, limit: 20 })
// history.nodes 是当前分支的对话节点，history.total 是分页前的条数。
await client.sessions.getRunResult(id, executionId)    // 所有者查询持久执行结果；尚无结束记录返回 null
await client.sessions.getRequestEvidence(id, requestId) // 所有者按原请求查询全部保留分支的消费身份
const page = await client.sessions.getSessionTurnsPage(id) // 聊天首屏 recent page
await client.sessions.getSessionTurnsPage(id, { before: page.nextBefore! })
// 从某条用户发言定位到最新（消息导航点窗口外的发言）：调用参数是 SessionTurnsQuery
await client.sessions.getSessionTurnsPage(id, { fromEntryId: "entry-id" })
// 当前分支上全部可导航的用户发言目录（entry_id + 标题 + 时间，不含消息体）
const index = await client.sessions.getSessionTurnIndex(id) // SessionTurnIndex
const first = index.items[0] // SessionTurnIndexItem
```

`getRequestEvidence` 仅查询原请求的消费身份，不返回消息正文。`consumed` 带 `executionId`，`not_found` 表示完整根历史中没有该请求；`unknown` 带 `reason`，表示匹配记录的执行身份不完整或冲突。缺文件、损坏、不完整读取和不符合契约的响应均抛错，不能当作未消费。查询覆盖 rewind 前保留的分支；是否重试仍须结合原请求回执并沿用原业务输入和 requestId。

创建会话时可以绑定 Streamable HTTP MCP 来源，并用可选 `description` 提供用途说明。
默认 `exposure: "lazy"` 只保存来源配置，创建时不连接 MCP；模型初始只看到来源名称和说明。
通过 `lazy_tool_search({query: "所需能力", limit: 8})` 全局搜索并获得命中工具的完整标识、
说明和参数 schema，再用 `lazy_tool_run` 调用。
首次搜索发现工具，同一执行内复用成功目录；下一次执行重新发现。失败不缓存，也不返回部分成功。

`exposure: "eager"` 以及非空 `eager_tools` 保持创建时发现并保存目录：eager 将 `include_tools`
允许的工具和完整 schema 直接加入执行模式的模型工具列表；`eager_tools` 可在 lazy 来源中选出
直接暴露的工具，也可指定 eager 来源中的优先工具。主运行和子智能体使用相同策略，计划模式不加载。
每个运行最多直接加载 32 个工具、64 KiB 完整工具定义；超预算的工具仍可通过搜索后 run 使用。
显式会话 refresh 只重新发现 eager 来源目录。调用始终经 Go MCP dispatcher，继续校验当前身份和工具权限。
Bearer 凭据只在创建或轮换时提交，查询不会返回它：

```ts
const sessionToken = "由适配器签发的会话令牌"
const { session_id } = await client.sessions.createSessionWithRequest({
  intent: "飞书对话",
  mcp_sources: [{
    id: "feishu",
    url: "https://adapter.example.com/mcp",
    bearer_token: sessionToken,
    include_tools: ["send_files"],
  }],
})
```

来源与白名单由创建或配置升级请求确定。查询来源和轮换凭据的 REST 接口见 Swagger；轮换时传入 `null` 可撤销某来源凭据。
`skip_confirmations: true` 会让该会话的普通轮次直接执行工具，适合由接入方自行承接交互的渠道会话。

### 升级已有会话的全套配置

会话所有者可通过 `GET/PATCH /api/sessions/{id}/configuration` 查询和升级已有沙盒会话，
保留 ID、对话历史、压缩摘要、用户文件及非方案技能。升级不重跑初始化或初始消息。
请求类型为 `UpdateSessionConfigurationRequest`，查询和升级返回 `SessionConfiguration`。

`CompactionPreference` 接受 `default`（常规）和 `economical`（节省用量）。创建或升级填写 `compaction_preference`，声明式 `SessionConfig` 填写 `compactionPreference`；未设置时使用常规策略。产品只声明偏好，具体额度、真实空闲判定与提前整理时机由 runner 负责。手动整理操作仍独立保留。

```ts
const current = await client.sessions.getSessionConfiguration(id)
const applied = await client.sessions.updateSessionConfiguration(id, {
  compaction_preference: "economical", // 可省略；default 使用常规策略，具体额度由 runner 决定。
  version: "pa-2026-10-12",
  expected_revision: current.revision,
  session_solution_asset_id: newSolutionAssetId,
  biz_role_id: "main",
  model: "your-model-id",
  enable_thinking: false,
  memory_enabled: true,
  disable_tools: [],
  env: {},
  skip_confirmations: true,
  compaction_ratio: 0.75,
  mcp_sources: [{
    id: "personal-assistant",
    url: "https://adapter.example.com/mcp",
    include_tools: ["send_user_message", "delegate_task"],
  }],
})
console.log(applied.version, applied.revision)
```

创建和配置升级均可直接提交 `session_solution_files: [{ path, content }]`（UTF-8）。
服务端负责暂存、校验、安装与清理，不需要额外上传/删除请求，也不占显式上传配额。
Solution 来源在 `solution_ref`、`solution_id`、`session_solution_asset_id` 和 `session_solution_files` 中选一个；只更新
`biz_role_id` 时使用当前方案。其他可升级字段如示例。省略字段保持旧值；数组和对象整体
替换，`[]`/`{}` 清空。只有 `enable_thinking`、`compaction_ratio` 接受 null，表示恢复默认。
角色省略时保留原角色，新方案不包含它则报错。MCP 同 ID 的来源省略 bearer_token 保留旧
凭据；新来源省略则匿名访问，显式 null 也表示匿名访问。已撤销来源必须显式提供凭据。
被删除的来源和被移出白名单的工具不能继续调用，查询不返回凭据。

全部校验（含 MCP 发现）成功后一起提交，失败继续使用旧配置。执行、压缩或轮次交接中
返回 409，请在轮次结束后重试；成功后下一轮生效。同一 version 同一请求重复提交安全且
revision 不增加，同 version 不同请求返回 409。`expected_revision` 可选，用于避免覆盖
另一份升级。首次查询未升级的会话返回 version=null、revision=0；version/revision 记录
本接口成功提交的升级，其他既有独立修改接口仍可使用，实际字段以查询的 configuration 为准。

配置升级只追加当前规则快照或撤回说明，不改写或过滤已有模型消息，保持对话消息前缀。
更换模型或修改 eager 工具 schema 时允许缓存失效。

回放会话不支持该接口。父子
关系、聊天分组、template_id、primary_skill_id 等创建或绑定字段提交后返回 422，未知字段
也返回 422。方案技能与用户已有技能同路径冲突时拒绝升级，用户文件不会被覆盖。

`SessionTurnsQuery` 的 `before` 与 `fromEntryId` 互斥；定位命中不了当前分支时服务端返回
404 / 409，而不是空窗口。目录的 `entryId` 与 `/turns` 的 `turn_id` 同源，可直接当 `before` 游标。

会话插件可通过 `client.sessions.listSessionPlugins(id)` 查询，并用
`client.sessions.setSessionPluginActivation(id, name, active)` 切换当前会话。列表项为 `SessionPlugin`；修改结果为 `SessionPluginActivation`，只返回选择和准备状态，安装事实需从列表获取。

账号级目录是 `client.plugins.catalog()`（`PluginsResource` 是 `client.plugins`
的类型）。它**不依赖任何会话**，返回 `PluginCatalogEntry[]`：`name`、`display_name`、
`icon`、`installed`。没有会话也要展示插件名称与图标的界面（例如首页的输入框连接器）
用它，而不是先建一个会话。

`icon` 是不透明的缓存 token（当前是包内容摘要），**不是路径**：把它交给
`client.plugins.fetchIcon(name)` 取字节再转 object URL，不要拿它拼 URL，也不要把
`<img>` 指向接口路径（token 用户会拿到 401/403）。

```ts
const { plugins } = await client.plugins.catalog()
// plugins: PluginCatalogEntry[]
//   name          技术 ID：路径、授权、缓存与调用一律用它
//   display_name  包声明的业务名；null 时界面回退到 name
//   icon          包内图标的 opaque token；null 表示没有可用图标
//   installed     当前用户是否安装了它

const blob = await client.plugins.fetchIcon(plugins[0].name)
const url = URL.createObjectURL(blob)
```

账号电脑目录是 `client.computers.listAccount()`，返回 `AccountComputerList`。它只回答
账号事实（登记过哪些电脑、此刻在不在线，`AccountComputer`），**不含**"本次会话能不能
用它"——那是会话接口 (`client.computers.list`) 的回答。两者混着说，用户就会把在线当成
已授权。

### MCP Apps 卡片与归档契约

标准 MCP Apps 卡片通过 `tool_ui` 投影到消息中，使用 `isMcpAppData` 校验 `McpAppData`。

会话留档、回调与上下文接口由 `client.sessions` 提供：
- 归档响应类型为 `McpAppArchive`（含可选的 `McpAppToolInfo`）
- 工具回调请求/响应类型为 `McpAppCallRequest`、`McpAppCallResponse`
- 模型上下文读写类型为 `McpAppContextState`、`McpAppContextUpdate`

插件可以在包内 `cn.com.bladeai.agent/config.schema.json` 用标准 JSON Schema
（Draft 2020-12）声明账号、token 或任意业务配置。声明了配置的插件用
`client.sessions.getSessionPluginConfig(id, name)` 读取声明与当前值，用
`client.sessions.updateSessionPluginConfig(id, name, { expected_revision, set, remove })`
保存；两者都要等到插件包已准备（即已激活过）才有内容，没有声明的插件返回
`state: "not_required"`。

```ts
const { config } = await client.sessions.getSessionPluginConfig(id, "crm")
// config: SessionPluginConfigState
//   state       "not_required" | "required" | "configured" | "error"
//   schema      包内声明的 JSON Schema（Draft 2020-12）
//   values      已存值，writeOnly 字段已被平台剔除
//   write_only  当前有值的秘密字段 JSON Pointer
//   revision    乐观并发用的版本号
//   errors      SessionPluginConfigError[]，逐条 { path, message }，不含用户输入
// 列表项 SessionPlugin.config 是 SessionPluginConfigSummary
// （SessionPluginConfigStateName 之外多一个 "unchecked"：列表只报本地已知事实，
// 不伪报已配置）

await client.sessions.updateSessionPluginConfig(id, "crm", {
  expected_revision: config.revision,
  set: [{ path: "/login/password", value: password }], // SessionPluginConfigSet[]
  remove: [],
} satisfies SessionPluginConfigUpdate)
```

图标用 `client.sessions.fetchSessionPluginIcon(id, name)` 取 `Blob`（自带凭据），
或 `client.sessions.sessionPluginIconUrl(id, name)` 取已鉴权 URL。

`set`/`remove` 只表达显式改动：没出现的字段保持原值，因此表单不需要回传秘密；
`null` 是一个合法值，不是删除。校验不通过或版本过期时请求被拒绝，磁盘上的旧
配置保持不变。平台只写用户 Home 下的 `~/.plugin/<plugin_id>/config.json`，不会
重启 MCP、清缓存或刷新 token。

文件打开方式由插件目录的 `file_openers` 声明，单项类型为 `PluginFileOpener`。
`client.plugins.getCatalogSnapshot()` 和 `subscribeCatalog()` 可观察已加载的目录；
`ensureCatalog()` 在缺少快照时按需加载，并与其他目录消费者共享在途请求。
这些方法本身不会在客户端启动时请求目录。

选定打开方式后，先用现有 `setSessionPluginActivation` 确保插件在对话中启用，再打开文件：

```ts
const app: FileOpenerInstance = await client.sessions.openFileOpener(sessionId, {
  plugin: "docx-opener-demo", opener: "edit", path: "公文/通知.docx",
})
const saved = await client.sessions.callFileOpener(sessionId, {
  token: app.token, request_id: "save-1", name: "save_document", arguments: {},
  file: "save", base_revision: app.file.revision,
})
```

`FileOpenerInstance` 包含界面资源、文件信息和本次打开的令牌。
保存成功后使用响应里的新版本；409 表示文件已变化，重新加载后再编辑。
文件打开方式实例不进入聊天历史。

### 会话回放（演示 / 彩排）

拿一个已经聊完的会话当素材，重现当时的回复和工具调用，**完全不调用模型**。
用来做演示和彩排：离线可跑、不花钱、不会临场翻车。

**它不是把现有会话切成回放模式，而是派生一个新会话**，源会话原样不动：

```ts
// 1. 检查这个会话能否作为回放素材
const { supported, reason } = await client.sessions.getReplayPreview(sourceId)
if (!supported) return show(reason)   // reason 可直接展示给用户

// 2. 派生回放会话——这一步才是"进入回放"，返回的是一个全新的 session_id
const { session_id: replayId } = await client.sessions.startReplaySession(sourceId, 2, {
  mode: "sandbox_files_only",
  preset: "technical",
})

// 3. 连上它，一出生就带着 replay 状态
const session = await client.sessions.connect(replayId)
session.getState().replay
// 回放状态包含倍速、来源、模式和演示设置
```

不传倍速时用 `DEFAULT_REPLAY_SPEED`；所有创建入口都该用它，免得同一个源对话
从不同入口开出来速度不一样。倍速类型是 `ReplaySpeed`，会话详情里的 `replay_state` 是 `ReplayState`。

`ReplayMode` 决定实际执行什么：`sandbox_files_only` 只还原沙盒文件，`live_tools` 在目标环境真实运行工具。
`ReplayPreset` 只填默认设置；`ReplaySettings` 可以覆盖失败卡片、未命中处理、台词提示和「下一步」按钮。
`ReplayToolAction` 用于处理现场工具暂停。读取回放状态中的 `tool_failure.id`，调用 `session.resolveReplayToolFailure({ id, choice: "skip" })` 可用录制结果播完这一轮。

**连上之后不会自动播——它跟用户对台词**（下面的 `session` 都是第 3 步连上的**回放会话**）：

```ts
// 源会话当初第一句问的是"帮我查下当前目录"
await session.send("帮我查下当前目录")   // 对得上：按倍速重现当时的回复和工具调用
await session.send("今天天气怎么样")     // 未命中：按 on_mismatch 的设置处理
```

**回放中的状态和动作**都挂在会话上，和 `send()` 同级：

```ts
session.getState().replay      // { isReplay, speed, sourceSessionId } | null（不是回放会话）
session.getState().viewerRole  // "viewer" 表示只读，改不动回放
await session.setReplaySpeed(2)
await session.setReplaySettings({ hide_failed_tools: true })
await session.exitReplay()     // 退出回放，之后的对话真的运行
```

改回放是 owner 专属（服务端 `PATCH` 走 owner 校验），只读身份下这两个动作是 no-op。

`replay` 是 `SessionState` 的一部分，跟着快照订阅走——Vue 直接接 `shallowRef` 即可，
不用自己拉状态：

```ts
const state = shallowRef(session.getState())   // session = connect(replayId) 的返回值
session.subscribe(() => (state.value = session.getState()))
// 模板里 state.value.replay?.isReplay / state.value.replay?.speed
```

连接会话时会一并拉好初始回放状态，所以第一帧就知道自己在不在回放。

**输入冲突**：`on_mismatch: "silent"` 在未命中时直接转为真实执行；`"ask"` 在还有录制轮次时发出 `replayMismatch`：

```ts
session.on("replayMismatch", ({ expectedMessage, actualMessage, respond }) => {
  respond("keep_replay")      // 按录制内容继续
  // respond("continue_replay")  // 从这里开始真的运行
})
```

`replayMismatch` **只交给最先注册的处理器**；一个都没注册时默认 `continue_replay`
（静默转为真实运行）。React 应用可直接用 `@blade-hq/agent-react` 的 `useReplay()`。

### 工作区文件

```ts
await client.sessions.listDir(id, "")                        // 列目录
const upload = await client.sessions.uploadFiles(id, "", fileInput.files) // 支持进度回调
upload.results[0] // { index: 0, path: "..." }，失败时为 { index: 0, error: "..." }
await client.sessions.writeFile(id, "notes.md", "# 内容")
await client.sessions.deleteFile(id, "notes.md")
client.buildAuthedUrl(`/api/sessions/${id}/files/report.pdf`) // 带鉴权的下载/预览地址
```

连接后的 `AgentSession` 提供最常用的短写法：

```ts
await chat.listDir("输出")
await chat.countFiles()                         // 递归统计，不含目录
await chat.downloadFile("输出/简历.md", "简历.md") // 浏览器下载
```

对符合评价条件的最新整体结果，可读取或更新当前用户的反馈：

```ts
const feedback = await client.sessions.listResultFeedback(id)
await client.sessions.putResultFeedback(id, assistantEntryId, {
  helpful: false,
  reason: "incomplete",
})
```

`ResultFeedbackReason` 是固定枚举；Server 会校验结果资格、写权限，并自行推导 Chat / 软件工厂场景和项目 ID。

### 模型目录

```ts
const { default: defaultModel, models, baseUrl, defaultServiceModel } = await client.models.list()
// models: Array<{ id, label, serviceModelId }>
// baseUrl: 平台默认模型服务的 OpenAI 兼容地址，自建应用带用户令牌可直接调；
//          各部署端口不同，别写死，老版本 Server 返回空串。
```

**建会话选模型用 `default` / `id`，直接调 `baseUrl` 用 `defaultServiceModel` / `serviceModelId`。**
两套名字不通用：`id` 是平台内部标识，平台接了多个模型服务时形如
`provider-xxx::deepseek-v4-flash`，拿它去调 `baseUrl` 只会得到「模型不存在」。
`serviceModelId` 为空串表示这个模型不在 `baseUrl` 那个服务上，做模型选择器时按它过滤。

```ts
// 自己调模型服务
const body = { model: defaultServiceModel, messages, stream: true }
```

`baseUrl` 是**服务端视角**的地址。平台常配成 `http://127.0.0.1:30000/v1`——从自己后端转发
没问题，直接交给浏览器就指向用户自己的机器了。默认形态是后端透传（密钥本来也不该进浏览器），
浏览器直连只适合这个地址对浏览器同样可达的场景。

### 远程电脑：client.computers

一个会话除了自己的运行时，还可以操作用户接入的其他电脑（`blade daemon connect` 接进来的机器）。
**用户接入的电脑默认在本次会话可用**，可以按会话停用。

```ts
const { computers } = await client.computers.list(sessionId)
// SessionComputerList → { computers: SessionComputer[] }
// SessionComputer: { id, label, os, arch, home, workspace, allowed_paths,
//                    online, enabled, last_seen_at, ... }

await client.computers.setEnabled(sessionId, computer.id, true)   // 启动
await client.computers.setEnabled(sessionId, computer.id, false)  // 停用
```

`online` 和 `enabled` 是**两件独立的事**：前者指那台电脑此刻连着后端，后者指这次会话允许使用它（默认启用，显式停用优先）。
离线的电脑也能先启动，等它连上就直接可用。`online` 由服务端读心跳时间判定，不做实时探测，
所以电脑离线时列表照样返回它——你拿得到「它离线了」这个结论。

智能体与会话工作目录始终在沙盒，远程电脑只提供命令、文件与画面能力。

`ComputersResource` 是 `client.computers` 的类型。

### 手机：client.phones

用户接进来的 Android 手机。手机在这台工作环境里就是一台 adb 设备，智能体可以直接
用 `adb` 命令操作它。和一键可用的电脑不同，手机要先在设置页拿到一把**接入密钥**
填进手机 App，App 连上来之后设备自动登记。

```ts
const { phones } = await client.phones.listAccount()
// PhoneList → { phones: PhoneDevice[] }
// PhoneDevice: { id, label, serial, model, android_version, created_at,
//                last_seen_at, online, adb_online, enabled, session_id }

await client.phones.setEnabled(sessionId, phone.id, true)   // 本次会话可以用它
await client.phones.setEnabled(sessionId, phone.id, false)  // 停用
```

`online` 和 `adb_online` 是**两件独立的事**，会单独坏：

- `online`：手机此刻连着后端。连上就算，不等沙盒。
- `adb_online`：沙盒里的 adb 此刻能对它执行命令。需要 adb 认证通过。

手机连着但沙盒里没装 adb、或者认证没过，`online` 仍然是 true 而 `adb_online` 是
false。合成一个「离线」会让人去排查网络，而问题在沙盒。

`PhoneState` 是把这两个字段折成 UI 状态的唯一出处（`phoneState(phone)`），不要
在调用方重新拼一遍判断。

```ts
const key = await client.phones.getKey()
// PhoneAccessKey → { key, hub_url, connector_url }

await client.phones.resetKey()   // 换一把新密钥并作废旧密钥
await client.phones.revokeKey()  // 作废，之后手机重连一律被拒
```

`key` 是以 `pk_` 开头的长期凭据，没作废就一直有效。`hub_url` 是服务器地址（协议+
主机+端口），`connector_url` 是手机 App 的下载地址，管理员可以配成自己的静态文件。

`PhonesResource` 是 `client.phones` 的类型，`PhoneDevice` / `PhoneAccessKey` /
`PhoneList` / `PhoneHealth` / `PhonePipeline` / `PhoneState` 是配套的公开类型。

## AgentSession

`getState().activePlan` 提供当前分支的计划快照。界面展示草稿后，用户可调用 `session.approvePlan(draft)` 确认该版本。返回 `accepted` 表示请求已进入持久队列，执行开始后会收到 `phase: "executing"` 的计划快照。

计划类型包括 `PlanDocument`、`PlanPhase`、`PlanNode`、`PlanLeafStatus` 和 `PlanAgentRef`。需要自行保存和重试批准请求的宿主，可将 `ApprovePlanInput` 和原始 `requestId` 一起传给 `send()`。

一个会话的实时状态机。**状态归属实例**：同一页面建多个会话互不干扰。

### 状态

```ts
chat.getState()
// {
//   messages,        聊天消息列表（直接渲染）
//   isStreaming,     是否正在回复
//   status,          会话状态：created / running / completed / failed /
//                    interrupted / waiting_for_input（未加载时为 null）
//   mode,            "planning" | "executing" | null
//   connection,      连接状态："connected" | "connecting" | "reconnecting" | "disconnected"
//   errorMessage,    最近一次运行错误
//   replay,          回放状态：{ isReplay, speed, sourceSessionId } | null
//   queue,           等待消息队列快照：{ session_id, revision, paused, pause_reason, items }
//   viewerRole,      "owner" | "viewer" | null（只读身份改不动会话）
//   nextBefore, loadingOlder,  历史分页游标与加载状态
//   turns, askAnswers, agentLoops, activeCompaction   进阶字段
// }

const unsubscribe = chat.subscribe(() => rerender(chat.getState()))
```

快照不可变：状态一变就换新对象引用，可直接接 React `useSyncExternalStore` 或 Vue `shallowRef`（见 public-skills 的 Vue 接入文档）。

### 动作

```ts
const receipt = await chat.send("你好")          // receipt.status 为 accepted 或 rejected
await chat.send("换个方案", { mode: "planning" }) // 指定模式/模型等选项
await chat.send("补充：预算不超过 5 万", { queueWhenRunning: true })   // 运行中入队；返回服务端确认结果与冲突原因
await chat.stop()                                // 停止当前回复（同时暂停队列，需 resumeQueue 继续）
await chat.compact()                             // 手动压缩上下文
if (chat.hasOlderHistory) await chat.loadOlderHistory()
chat.dispose()                                   // 彻底释放（什么时候该调见下方说明）
```

> **什么时候调 `dispose()`？** 组件卸载时**不要**调 —— 会话实例由 client 缓存着，用户切走再切回来能直接复用，历史消息不用重新加载。只有这两种情况才调：
> 1. 用户明确关闭或删除了这个会话，之后不会再回来；
> 2. 页面长期开着并且会不断创建一次性会话（比如批量任务面板），需要主动回收。

### 等待消息队列

队列由服务端持久化：运行中发送、暂停期间发送都进入队尾，按顺序逐条执行；关掉页面不影响已确认的入队，重新打开恢复真实状态。等待消息**不会**提前伪装成聊天记录——它只在队列区域展示，真正被接收后才进入消息流。

```ts
const receipt = await chat.send("顺便看下这个报错", { queueWhenRunning: true })
// receipt: { status, requestId, itemId, queueStatus, executionId }

await chat.updateQueuedMessage(item.id, item.version, "改好的正文")
await chat.reorderQueuedMessages(queue.revision, pendingIdsInNewOrder) // ordered_ids 必须是当前 pending 条目 id 的完整集合
await chat.cancelQueuedMessage(item.id, item.version)
await chat.deliverQueuedMessage(item.id, item.version) // 立即补充：交给当前运行在下一个接收点消费
await chat.resumeQueue()   // 暂停后继续执行
await chat.refreshQueue()  // 手动拉一份权威快照（首次连接与每次重连已自动拉取）
```

`chat.getState().queue` 是 `SessionQueueSnapshot`：`{ session_id, revision, paused, pause_reason, items }`。它只会被 revision 更新的快照替换——乱序到达的旧广播不会把新状态顶回去。`items` 只包含 `pending`（待执行）与 `delivering`（等待接收）。

- **冲突处理**：`conflict` 表示乐观并发或状态校验失败，服务端快照已自动刷新到本地，此时保留用户草稿并说明原因即可；`ok=false` 且 `snapshot` 为 null（例如鉴权失败）时不要改动本地队列。`send` 结果未知时持续以同一个 requestId 重试，直到收到明确回执或本地等待被停止。

### 页面协作：让智能体和你的页面互动

**页面状态与业务后端 → 智能体**：

```ts
await chat.attachApp({
  cli: {
    command: "library",
    runtime: "python",
    source: new URL("./agent/library_cli.py", location.href),
  },
  getContext: () => ({
    route: location.pathname,
    selectedBookId: bookStore.getState().selectedBookId,
  }),
})
```

`getContext` 在每次 `send()` 调用内采集一次；BA 首次接收时冻结这份派生页面快照，同 ID 重试不能覆盖它。快照适合承载本条输入关联的路由、选中对象等轻量状态，不跟踪后来页面导航。实际消费时需要更新的业务数据用已准入的 `contextSources` 或开发者自己的 CLI 读取。`command` 是智能体在 Bash 中直接执行的命令名，不会套在 `blade` 命令下。

`runtime: "python"` 使用沙盒系统 Python 运行单文件脚本；`runtime: "executable"` 接受能在 Linux 沙盒运行的可执行文件。`source` 可传 `Blob`、`File` 或浏览器可读取的 URL。应用 CLI 安装成功后随会话工作区保留；运行时可通过 `BLADE_APP_CONTEXT_FILE` 读取同一份页面上下文 JSON。

**智能体 → 页面**（例如智能体让地图高亮某个点）：

```ts
chat.onCommand("map.highlight", (payload) => {
  // payload 类型是 unknown（内容由技能作者决定），用前自行断言或校验
  const { points } = payload as { points: Array<{ lng: number; lat: number }> }
  map.highlight(points)
})
```

`"map.highlight"` 这个 action 字符串从哪来？——它是**技能作者**在工具实现的返回值里写的。技能侧（Python 工具）长这样：

```python
def highlight_points(points):
    return {
        "ok": True,
        "message": f"已定位 {len(points)} 个点位",
        "_meta": {"bridge": {"action": "map.highlight", "payload": {"points": points}}},
    }
```

后端会把 `_meta.bridge` 从对话历史里剥离（LLM 看不到它），单独送到前端。所以 action 是**技能作者和页面开发者之间约定的暗号**，SDK 不限制取值。在 `onCommand` 注册之前到达的指令会被缓冲，注册时立刻补投，不存在"注册晚了漏消息"。

**页面 → 智能体**（例如用户在地图上选了个点）：

```ts
chat.attach("选中点位", { lng: 116.4, lat: 39.9 }) // 变成聊天输入框里的附件
chat.insertText("请分析这个区域")                   // 往输入框追加文字（不发送）
await chat.send("这里适合开店吗？")                 // 直接发消息
```

`attach` / `insertText` 需要有渲染层（ChatView 或你自己监听 `attachRequested` / `insertTextRequested` 事件）才有可见效果；纯脚本场景直接用 `send`。

### 语义事件（进阶）

大多数场景用不到——React 用 hook、指令用 `onCommand`。需要精确监听时：

```ts
chat.on("toolCall",   (e) => console.log("调用工具", e.toolCall.name))
chat.on("toolResult", (e) => console.log("工具结果", e.toolCall.result))
chat.on("message",    (e) => console.log("新消息", e.message))
chat.on("chatEnd",    (e) => console.log("回复结束", e.status))
chat.on("error",      (e) => console.error(e.message, e.code))
```

`error` 的 `message` 是可以直接展示的业务文案；`code` 是服务端给的机器可读原因（如 `owner_timeout` / `route_broken` / `owner_busy`），调用方据此决定要不要提示重试，不要解析 `message`。同一组原因也以 `AgentSessionError.code` 的形式抛出（`send()` 这类只回布尔值的入口从 `error` 事件拿），队列 API 则通过 `QueueOperationResult.code` 给出。

`SessionState.preparationError` 表示指定 `requestId` / `runId` 的输入尚未开始执行，例如执行环境容量不足。宿主可展示其中的 `message`，告知用户联系管理员并继续等待；不要把它当作消费回执或执行失败，也不要重发新请求。该状态随持久日志实时更新、重连恢复，并在原执行开始或结束时清除；普通执行错误仍由 `errorMessage` 表达。


完整事件表见 `AgentSessionEvents` 类型定义（含 `modeChange` / `workspaceChanged` / `artifact` / `notification` / `backgroundTask` / `taskListUpdated` / `rewind` / `replayMismatch` 等）。`toolResult.source` 区分实时结果、首次连接回放和断线重连回放；`on()` 返回取消函数，handler 抛异常只告警、不影响会话。

分页响应是 `SessionTurnsPage`，其中 `nextBefore: string | null` 是唯一的“还有更早历史”真值。历史页面指令通过独立的 `HistoricalCommand` 日志恢复，不混进展示页。

## 长尾 REST：用原生 fetch

SDK 只类型化会话、登录、headless 三类接口。其余几百个后端接口一律不封装——
对照 Swagger（`<后端地址>/docs`）用原生 `fetch` 调用，把 `client.token` 填进
`Authorization` 头即可：

```ts
const resp = await fetch(`${baseUrl}/api/memories/search?q=xxx`, {
  headers: { Authorization: `Bearer ${client.token}` },
})
const memories = await resp.json()
```

不做通用包装是有意的：包装唯一的增值是自动带令牌，代价却是要补齐
PATCH / query / FormData / AbortSignal 等完整 HTTP 语义（否则不够用），
而且 SDK 隐式携带凭据存在误把令牌发往第三方域的风险。显式暴露 `client.token`
让责任边界回到标准 `fetch`，两个问题都不存在。

> **安全约束**：`client.token` 只应发往 `baseUrl` 同源的接口。不要把它附加到
> 第三方域名的请求上——那等于把用户的访问凭据交给别人。

## headless：一次性问答

```ts
// 无头模式：直接拿结构化结果，不需要自己处理流式事件
await client.headless.run("统计上月订单量", { schema })
```

## 版本

接入目标环境前读取公开的 `GET /api/version`，按返回版本安装并钉住 SDK；
NPM 的默认分发版本可能落后于目标 Server。

Server 不因 SDK 身份或版本拒绝 Socket.IO 连接。该兼容边界统一见
[仓库指引](../../../AGENTS.md#兼容性)。
发布规则见 [release Skill](../../../.claude/skills/release/SKILL.md)。

## 自己渲染消息

`message.content` 有两种形态：纯文字时是字符串；带图片、文件的消息则是内容块数组。别自己写 `typeof` 判断，用这几个函数，两种形态都能处理：

```ts
import {
  getTextContent,
  getImageParts,
  getFileParts,
  groupMessagesByLoop,
  contentPreview,
} from "@blade-hq/agent-client"

// 文字部分
getTextContent(message.content)        // "帮我看看这张图"

// 图片部分：返回 [{ type: "image_url", image_url: { url } }, ...]
getImageParts(message.content).map((part) => part.image_url.url)

// 文件部分
getFileParts(message.content)

// 其他
groupMessagesByLoop(messages)          // 按主/子智能体分组（智能体会派生子智能体干活）
contentPreview(message.content, 80)    // 截断预览
```

错误消息在普通聊天界面展示前用 `chatErrorForDisplay(message)` 转成稳定的业务文案，
避免把内部路径或传输诊断暴露给用户；仅开发者界面显式传入第二个参数 `true` 保留原文。

一个完整的渲染示例：

```tsx
function Message({ message }: { message: ChatMessage }) {
  const text = getTextContent(message.content)
  const images = getImageParts(message.content)
  return (
    <div>
      {text && <p>{text}</p>}
      {images.map((part) => (
        <img key={part.image_url.url} src={part.image_url.url} alt="" />
      ))}
    </div>
  )
}
```

### 在消息中引用技能

`SkillRef` 表示技能身份，`MessageRef` 是技能与插件引用的联合类型；`normalizeMessageRefs` 可校验和去重引用。自定义技能选择器把技能身份放进 `refs`，正文保留用户输入。运行时另行提供技能描述和文件路径，智能体根据原文判断解释、比较还是使用。

```ts
session.send("@org/data-analysis 这是什么？", {
  refs: [{ provider: "skill", id: "org/data-analysis", label: "org/data-analysis" }],
})
```

技能引用仅属于本条消息。`transformSlashCommand` 只把 `<skill>名称</skill>` 标记转换为 `@名称`，不会增加执行或安装指令；调用方仍需单独发送 `refs`。

自定义消息界面可调用 `parseSkillMessage(text, refs)`，获得去重的技能身份与供展示的正文。它识别当前消息引用和 2610 消息中的技能指令、内联标记。

## 运行错误说明：userFacingErrorText

运行失败时，服务端通过 `system:error` 推送错误说明，同一段说明也会随失败回合写进历史（回合上的 `error_message`）。自己渲染消息时，实时与历史两条路径都应经过 `userFacingErrorText(message)`：平台确认沙盒内存超限的原始报错会换成统一的友好说明，普通进程退出码 137 及其他错误原样返回。`AgentSession` 自带的状态已经做了这一转换，只用 `getState()` 时不需要再调用。

```ts
import { userFacingErrorText } from "@blade-hq/agent-client"

const text = userFacingErrorText(turn.error_message ?? "")
```

## 常见问题

| 现象 | 原因与解法 |
| --- | --- |
| 401，提示未登录 | 浏览器调 `client.auth.login()`；脚本检查 token 是否有效 |
| login() 报"弹窗被拦截" | 浏览器设置里允许该站点弹窗，或改用 PAT |
| login() 报 403 来源未允许 | 让管理员把你的页面 origin 加进后端 `BLADE_SDK_AUTH_ALLOWED_ORIGINS` |
| socket 一直 connecting | 检查 baseUrl 是否可达、跨域时后端是否允许你的 origin |
| onCommand 收不到指令 | 确认技能工具返回值里写了 `_meta.bridge`，action 拼写与注册一致 |

更多接入教程（Vue 完整示例、GIS 协作闭环、AI 助手接入指南）见 [public-skills 文档站](https://github.com/blade-hq/public-skills)。

## `<blade-chat>` 的挂载式渲染器

`<blade-chat>` 与 Vue 接入方拿不到 React，所以区块定制用「挂载式渲染器」：SDK 给一个 DOM 节点和这个区块的数据，你自己把内容挂上去，返回清理函数（或 `{ update, destroy }`，数据变化时原地更新）。

```js
const chat = document.querySelector("blade-chat")
chat.renderers = {
  toolCall: {
    // 返回 false 的区块走默认渲染
    match: ({ toolCall }) => toolCall.name === "draw_chart",
    mount(target, { toolCall }) {
      target.textContent = `图表参数：${toolCall.arguments}`
      return () => { target.textContent = "" }
    },
  },
}
```

挂载节点位于 `<blade-chat>` 元素自己的子节点里（通过 `<slot>` 显示在对应位置），所以页面上的普通样式对它生效。可定制的区块与数据形状见 `BladeChatMountRenderers`（`toolCall`、`userMessage`、`assistantText`）；相关类型：`MountRenderer`、`MountRendererObject`、`MountResult`、`MountHandle`。Vue 项目用 `@blade-hq/agent-vue` 的 `defineMountRenderer` 直接包装 Vue 组件。

## 账号连接器

内置飞书返回 `authorization.type="device"` 时，使用 `connectors.authorization(name)` 读取 `ConnectorAuthorization`，以 `connectors.authorize(name, action, pushUrl?, options?)` 推进授权。`ConnectorAuthorizationAction` 的 `authorize` 由 SW 按当前状态推进应用注册、核验与本人授权，`poll` 继续当前步骤，客户端只展示 `current_step` 的当前操作；应用注册、本人读取、取消和核验入口仍保留。`activation_pending=true` 表示新连接待首次完成，刷新后仍应保留默认启用意图；成功 finish 或明确停用后变为 false，已有记录缺字段不推断为新连接。空槽位返回 false，实际创建连接后的响应再变为 true。显式 `finish` 提交 BA 可执行能力，`ConnectorAuthorizationOptions.enable=false` 可在增加能力时保持 BA 已停用；`bind`、`pause`、`resume` 独立管理 PA 接收订阅，不改变 BA 启用状态。SW 保存并刷新全部飞书凭据，BA 服务端以当前用户 PAT 访问 SW HTTP MCP；浏览器只读取展示链接和脱敏状态。详情见 [飞书 SW 接入设计](../../../docs/specs/261026-feishu-sw-mcp/design.md)。

`ConnectorDomain` 与 `ConnectorCapability.category/category_name` 提供业务分类；`operations` 对每个 `tool_name` 分别给出有效权限 `status`、实现状态 `executable` 和实际动作 `effect`，`capability_id` 对应授权选择。`ConnectorApprovalStatus` 区分 `exempt`、`review_required` 与 `unknown`，必须结合 `approval_evidence` 展示，未知不能当作免审核。`ConnectorPermission.approval_status` 提供同样的结构化判断，原 `approval` 保留平台说明。`catalog_revision` 是业务目录内容版本；新增工具采用 SW 的实际 MCP schema，BA 服务端固定连接身份，平台权限和资源范围仍逐次校验。`ConnectorAuthorizationStep` 和 `ConnectorAuthorizationFailure` 提供当前步骤、可重试性、下一步与排查编号；部分失败不会清除已有授权。`connectors.authorizationPlan(name, capabilities)` 返回 `ConnectorAuthorizationPlan`，仅预览本次权限差异，并分别返回已就绪、需要本人授权、管理员审核、审批未知和不支持的能力集合；`connectors.diagnostics(name)` 返回 `ConnectorDiagnostics`，其中 `ConnectorAuditEvent` 是脱敏审计记录，`ConnectorRuntimeDiagnostics` 描述消息通道和 PA 投递的实际记录。`subscription_state` 分别表示未绑定、启用、暂停或失效，不能只用扫码成功判断收消息链路。

`ConnectorArtifact` 描述 SW 按用户、连接和应用隔离的临时文件，包含 SHA256、大小、来源与到期时间。`connectors.uploadFile(name, blob, fileName, requestId)` 把明确选择的附件经 BA 同源代理上传，重试复用原编号；`downloadFile(name, artifactId)` 返回经过 BA 鉴权的 Blob，不能把私有 `download_path` 当作公开分享链接。用户 PAT 只在 BA→SW 传输，不进入文件工具参数或浏览器响应。智能体可沿现有 `lazy_tool_run` 的 `files.read` 传一个当前会话相对文件，由平台安全暂存并注入 `artifact_id`；下载工具可用 `files.write` 把经过大小、SHA256 校验的产物保存到会话 `plugin-output`。不接受任意主机路径或远程下载地址，失败不发布输出文件。

飞书的 `disconnect(name)` 仅停用 BA 绑定，保留 SW 账号与 PA 订阅。重新启用通过显式 `finish` 动作完成；停止推送可用 `pause`；移除连接并重新关联使用 `authorize(name, "remove", undefined, { expected_connection_id: view.connection_id })`。仅 SW 确认移除后清空旧绑定和目录，保留当前用户 PAT；不会删除飞书后台应用或自动发起新关联。成功后的目录暂不可读仍返回 disconnected 与 `catalog_unavailable=true`，不恢复旧应用。

连接器列表的可选 `icon` 字段是包内图片的 data URL，可直接显示；未声明或图片无效时为空，不传给安装插件的图标下载接口。

`client.connectors.list()` 列出当前用户沙盒中创建的连接器及随项目发布的内置连接器，来源分别为 `personal`、`builtin`，无需商店安装；`listForSession(sessionId)` 同时返回当前对话的启用状态。`read(name)` 获取认证表单与连接状态；`connect(name, update)` 保存个人配置并执行真实认证；`verify(name)` 验证已有连接；`disconnect(name)` 清除普通连接器的连接和个人配置（飞书仅停用 BA）。每用户每连接器只有一个连接，修改账号更新原连接；密码与私有状态不通过读取接口返回。认证通过后，用 `sessions.setSessionPluginActivation(sessionId, name, true)` 在沙盒对话中启用；包内容变化后需要重新连接。

相关类型：`ConnectorsResource`、`AccountConnector`、`ConnectorConnection`、`ConnectorConnectionView`。

### 独立飞书机器人

`BladeClient.feishuBots`（`FeishuBotsResource`）按当前用户访问独立机器人，不更新 `connectors` 的默认办公绑定。`list()` 仅列出 purpose 为 bot 的实例；`create(requestId)` 使用持久请求编号，重试复用原值。`get(id)`、`authorize(id, action, options?)`、`bind(id, pushUrl)`、`pause(id)`、`resume(id)` 返回 `FeishuBotConnection`，`disconnect(id)` 返回 `{disconnected:true}`。扫码步骤用 `FeishuBotAuthorizationAction` 和 `FeishuBotAuthorizationOptions`，只展示 SW 返回的授权链接。扫码成功不代表订阅已启用，应检查 `subscription_state`。

`getMessage`、`getHistory`、`resolveNames`、`getChatInfo`、`listChatMembers`、`listChatBots` 与 `downloadResource` 都要求原始 `FeishuBotReferenceScope`。`getDocument` 用调用方明确提供的 owner 办公连接及其来源，机器人不能借用本人的文档授权。接口保留 SW 的 `FeishuBotOperationResult<T>`，消息查询的 `data` 是 `FeishuBotPlatformResult<FeishuBotMessagePage>`，其中包含原生 `FeishuBotRawMessage`；名字查询是 `FeishuBotNames`，群成员是 `FeishuBotMember`。请求类型分别为 `FeishuBotScopedRequest`、`FeishuBotMessageRequest`、`FeishuBotHistoryRequest`、`FeishuBotResourceRequest`，不提供任意 URL 或 operation 调用。

`FeishuMarkdownOptions` 定义可选 `question: FeishuMessageQuestion`（持久问题 id 和选项 id/label）及 `card_callback_enabled`；回调默认关闭，只在核实当前应用回调配置后开启。`text` 直接传 Markdown，由 SW 共用转换。

`sendMessage(id, FeishuBotSendRequest)` 和 `replyMessage(id, FeishuBotReplyRequest)` 要求固定 `idempotency_key`（最多 50 字节）。保存 `FeishuBotReceipt.operation_id`；`unknown` 表示结果未知，应使用 `getReceipt(id, {operation_id, reference_scope})` 查询，不能改编号再发送。文件发送先用 `uploadArtifact(id, blob, filename, requestId)` 暂存，再用 `uploadFile(id, FeishuBotUploadFileRequest)` 或 `uploadImage` 上传平台，最后 `createMessage(id, FeishuBotCreateMessageRequest)`。上传和创建均保留各自原 `request_id`，平台文件标识在回执的 `result.data` 中。

`FeishuBotArtifact` 含临时产物的大小、摘要、来源与下载路径。`downloadArtifact(id, artifactId)` 返回鉴权后的 `Response`，BA 在返回字节前验证大小和 SHA256。路径只用于 BA 同源下载，不是可分享 URL，也不是沙盒内路径；宿主须将字节登记到自己的持久附件链路后供沙盒使用。

`getMessage`、`getHistory` 和 `getForwardedMessages` 默认以机器人身份读取；明确指定办公连接及原 scope 时可传 `identity:"user"` 读取个人消息。`sendMessage` 支持 `user_id` 私聊指定的同应用 open_id。

`getUserInfo` 返回当前机器人可见的 `FeishuBotUser`。`getForwardedMessages` 保留平台消息列表和 `upper_message_id`，由宿主转换库处理合并转发。`getDocumentMetadata` 使用明确指定的办公连接，按 `FeishuDocumentType` 查询 `FeishuDocumentMetadata`；机器人名称直接用连接的 `label`。`getReceipt` 的 `FeishuBotReceiptQuery` 允许三种原身份之一：`operation_id`、文本发送的 `idempotency_key`、文件上传/创建的 `request_id`。HTTP 断连后可用原 key 查回执，无需先取得 operation_id；查询不自动重发。

`replyTypedMessage(id, FeishuBotReplyTypedMessageRequest)` 用固定 `request_id` 回复原消息，参数为 `{params:{message_id},data:{msg_type,content},reference_scope,request_id}`，支持图片、文件等与 `createMessage` 相同的消息类型。文件 key 放在 JSON 编码的 `content` 中；响应丢失后仍通过原 `request_id` 查询回执。

回执查询仅在 HTTP 200 且 `ok:false`、`error.code:"NOT_FOUND"` 并保留原 `reference_scope` 时表示该连接没有持久回执，可以复用原 key 重试。网络错误、数据库错误及 `unknown` 均不代表未执行。`replyTypedMessage` 还支持 `data.reply_in_thread` 指定在线程内回复。

## 第一方内部入口

`@blade-hq/agent-client/internal` 是内置 Web、浏览器插件与 `@blade-hq/agent-react` 共用的内部件（状态机细节、判定逻辑、低层通道）。它随包发布，但**不属于公开面**：不写进本文档与 `public-api.md`，版本之间可以随时改动或删除。接入方只用主入口。

## 附录：公开类型索引

已有会话可调用 `await session.selectModel("模型标识")` 立即切换模型，无须额外发送消息。父子任务后续模型调用沿用会话当前选择；正在调用的旧模型会取消，正在执行的业务工具保留。返回 `false` 表示选择失败，并通过会话的错误事件反馈原因。因模型调用失败停止的任务会接续执行；主动停止或等待用户回答的任务保持原状态。

`ActionOrigin` 描述来源，`ActionPlace` 描述可核验的原会话。`client.actionOrigins.register/bind` 供受信应用后端登记输入来源，并在发送前绑定不可变的会话和 request ID。沙盒运行凭证不能调用这些登记接口；不要从模型参数生成本人来源。

完整签名见 [public-api.md](./public-api.md)（由 `scripts/public-api-report.mjs` 生成并在 CI 校验）。

- **客户端与登录**：`BladeClient`、`BladeClientOptions`、`UploadProgress`、`BladeApiError`、`LoginOptions`、`LoginResult`、`TokenStorageMode`、`AuthResource`、`ExchangeCodeParams`、`ExchangeCodeResult`、`ProvidersResponse`、`UserInfo`
- **SDK 身份**：`SDK_NAME`、`SDK_VERSION`
- **百变包与共享数据**：`ProfileResource`、`PacksResource`、`PackRecordsResource`、`PackProfile`、`ProfileAdjustment`、`PersonalLayoutOperation`、`StyleSummary`、`StyleAppearance`、`ProfileComponent`、`PackManifest`、`PackLayoutOperation`、`InstalledPack`、`PackEvent`、`PackRecord`、`PackRecordQuery`；隔离页面宿主使用 `attachPackPageBridge`，协议与生命周期见 [Pack pages](docs/pack-pages.md)。
- **实时会话**：`AgentSession`、`AgentSessionError`、`AgentSessionEvents`、`AgentSessionEventName`、`SessionState`、`WorkflowRunState`、`WorkflowRunEntry`（`SessionState.workflowRuns` 的形态）、`ConnectionStatus`、`InputKind`、`SendOptions`、`AttachAppOptions`、`AskUserAnswerData`、`AgentLoopInfo`、`ActiveCompactionState`、`ReplaySnapshot`
- **声明式会话**：`SessionDefinition`、`SolutionDefinition`、`SkillDefinition`、`SkillFile`、`SessionConfig`、`TextFile`、`SessionSetupError`、`SessionSetupStage`
- **会话消息队列**：`SessionQueueSnapshot`、`QueuedMessage`、`QueuedMessageStatus`、`QueueMessageOptions`、`QueueOperationResult`
- **页面协作**：`CommandHandler`、`BladeChatMountRenderers`、`MountRenderer`、`MountRendererObject`、`MountResult`、`MountHandle`
- **会话资源（REST）**：`SessionsResource`、`CreateSessionRequest`、`McpSourceConfig`、`PaginatedSessionsResult`、`SessionInfo`、`SessionStatus`、`SessionDetail`、`DEFAULT_REPLAY_SPEED`、`ReplaySpeed`、`ReplayState`、`SessionTurnsPage`、`SessionTurnsQuery`、`SessionRequestEvidence`、`SessionRunResult`、`FileEntry`、`UploadFileEntry`、`UploadFilesOptions`、`AppCliDefinition`、`AppCliAttachment`
- **模型目录**：`ModelsResource`、`ModelCatalog`、`ModelOption`
- **沙盒脚本**：`SandboxResource`、`SandboxScriptRequest`、`SandboxScriptResult`。`client.sandbox.execute({ script, cwd, timeout })` 在当前登录用户的沙盒执行脚本，无需创建智能体会话；`cwd` 使用绝对路径，`timeout` 单位为秒，默认及最大值为 120。结果包含合并诊断输出 `output`、独立标准输出 `stdout` 及其截断标志 `stdout_truncated`、可为空的退出码、超时标志和错误信息；无法启动或无法确认停止时应检查 `error`，不能仅凭退出码判断成功。
- **远程电脑**：`ComputersResource`、`SessionComputer`、`AccountComputer`
- **Headless**：`HeadlessResource`、`RunOptions`、`RunResult`、`RunTrace`
- **消息**：`ChatMessage`、`MessageContent`、`MessageContentPart`、`TextContentPart`、`ImageUrlContentPart`、`FileContentPart`、`ToolCallInfo`、`WorkflowStepInfo`(固定流程运行时每步的留档，挂在 `workflow:run` 的 `ToolCallInfo.workflow_steps` 上)、`MemoryRefInfo`、`getTextContent`、`getImageParts`、`getFileParts`、`contentPreview`、`groupMessagesByLoop`、`chatErrorForDisplay`、`transformSlashCommand`、`SkillMentionAvailability`、`userFacingErrorText`

会话列表和详情的 `SessionInfo.initiator` 表示首次发起来源：`ui` 为界面，`sdk` 为 SDK；旧会话缺少可靠记录时为 `unknown`，尚未发起会话时为 `null` 或未提供。它不等同于后台运行标记 `is_headless`，后续继续会话不会改变来源。

## 主题协作与资产引用

`client.chatGroups` 保持既有资源名称和 `/api/chat-groups` 路径，界面称为“主题”。
列表新增 `role`（`owner` / `editor` / `viewer`）和 `member_count`；`session_count` 仅表示当前用户自己的会话数。

- `listMembers` / `addMembers` / `updateMember` / `removeMember` 管理成员。只有所有者可以邀请、改角色或移除他人；普通成员可移除自己以退出。
- `listTasks` / `createTask` / `updateTask` / `deleteTask` 管理任务。`createTask` 的 `start_agent: true` 由服务端创建提交者的私人会话并开始处理。启动失败时任务仍保留，接口返回错误，不应盲目重建任务。
- `listAssets` / `readAsset` / `uploadAsset` / `createAssetFolder` / `deleteAsset` 访问平台资产；`submitSessionAsset` 将当前用户的沙盒会话文件复制到资产。所有请求仍由服务端鉴权。
- `session.send(text, { topicAssetRefs: [{ topic_id, path }] })` 为本条消息选择资产；省略时不继承上一条选择。服务端重新解析元数据，通过 Context 提供拉取指引，不自动读取正文。
- `ChatMessage.topic_asset_refs` 是实时与历史一致的展示引用，不能当作访问许可。主题成员不会因此获得其他成员的会话读取权；任务的 `session_id` 只返回给该会话所有者。

资产引用目前是专用字段，不依赖通用 `context_refs` 注册机制。


主题类型：`ChatGroup`、`ChatGroupRole`、`ChatGroupMember`、`ChatGroupTask`、`CreateChatGroupTask`、`UpdateChatGroupTask`、`ChatGroupAsset`、`ChatGroupAssetList`、`TopicAssetRef`。`normalizeTopicAssetRefs` 仅规范化展示引用并去重，不代替服务端鉴权。

### 插件条目选择

`PluginRef` 保存 `{ provider: "plugin", plugin, server, id, label }`，`normalizePluginRefs(value)` 按插件、服务和条目 id 去重。label 只用于展示，条目权限和全文由服务端按当前账号重新读取。

`session.send(text, { refs })` 选择本轮条目；不传 refs 继承上一轮选择，`refs: []` 清除，新的数组替换。AskUser 和暂停续跑沿用本轮冻结内容，下一条新消息才重新读取。流式消息和历史消息都保留 `message.refs`。

`ToolEvidence` 是工具调用的原文快照类型。`ToolCallInfo.evidence` 保存引用编号、原文、插件包摘要及具体调用身份；历史查看直接使用该字段，插件停用或卸载后仍可核查当时内容。

Solution 的 `skill_tools_enabled`、是否为 `solution-app`、是否采用 `night_build` 安全策略会影响 system 前缀，属于创建时策略；升级时跨值修改返回 422，其他字段也不会部分提交。角色规则和方案技能可正常升级。

非默认模板绑定的会话不能通过 Solution selector 转换为方案会话（422）；普通运行配置仍可升级，模板绑定保持原样。

已应用的版本 ID 持久保留：当前版本相同请求幂等返回；被后续升级覆盖的版本返回 409，禁止延迟重试回滚配置。主动回退配置应提交新的版本 ID。

分组会话复用现有 validate_group_session 约束，只允许通用助手；切换到业务 Solution 返回 422，普通运行设置可升级，分组绑定保留。


### 匿名会话

创建匿名会话需要已认证的客户端。每个匿名会话使用独立持久沙盒，不继承创建者的文件、记忆、个人环境变量或登录凭据。UUID 链接授予该会话的查看、聊天及文件访问权限，请妥善保管。当前不自动回收。

```ts
const account = new BladeClient({ baseUrl, token: userPat })
const { session_id } = await account.sessions.createSessionWithRequest({ anonymous: true })
const link = `${baseUrl}/anonymous/${session_id}`

// 访客只有 UUID 即可连接，不需要账号令牌。
const visitor = account.forAnonymousSession(session_id)
const session = await visitor.sessions.connect(session_id)
await session.send("你好")
// 用完后释放；匿名客户端在最后一个会话引用释放时断开连接。
session.dispose()
```

也可以使用 `new BladeClient({ baseUrl, anonymousSessionId: session_id })`，并把它交给 `BladeProvider` / `ChatView`。`account.sessions.create({ anonymous: true })` 会自动返回已连接的匿名 `AgentSession`；`ChatView createOptions={{ anonymous: true }}` 同样先认证创建，再使用会话凭证连接。账号客户端与匿名客户端分别持有连接，匿名客户端不能创建会话或访问用户级资源。匿名会话只支持 sandbox，不能绑定已有聊天分组、父会话或启用个人记忆。

每个账号最多保留 6 个匿名会话；超过时创建返回 409。使用已认证账号客户端管理和删除旧会话：

```ts
const retained = await account.sessions.listAnonymousSessions()
await account.sessions.deleteAnonymousSession(retained[0].id)
```

删除会永久移除该会话的沙盒、文件与历史，原链接失效。会话凭证不能调用管理接口。

## 后端应用工具连接

`client.connectToolProvider({ providerId, capability, tools })` 返回 `ToolProvider`。仅用于 Node 后端；BA 用户 token 由 BladeClient 提供。`await provider.ready()` 等待已鉴权注册，再将 `provider.url` 和 capability 配入会话 `mcp_sources`。providerId 与 capability 由应用持久化，重连复用。

`ToolProviderOptions` 定义注册参数，`ProviderTool` 定义工具与处理函数，`ProviderToolResult` 定义调用结果。

工具包含 `name`、`description`、`inputSchema` 与异步 `handler(arguments, { sessionId, signal })`；结果为 `content`、可选 `structuredContent` 与 `isError`。sessionId 来自 BA 已授权调用，应用还应校验它对应自身业务会话。AbortSignal 表示取消请求，不保证业务回滚。连接恢复不重放调用；业务动作应使用应用自己的幂等 ID。`provider.dispose()` 关闭连接。SDK 退出登录/更换后端也会关闭来源。

直连使用 `/api/app-tools/connect`，HTTP 后端对应 ws，HTTPS 对应 wss。应用主动连接 BA，每 20 秒发送一次文本心跳，无需暴露回调地址。BA 确认请求尚未投递时会短暂等待应用重连，最长 8 秒。投递结果未知时，仅声明 `annotations.idempotentHint` 的工具允许 BA 重试。业务处理函数可以返回 `isError`，抛出的 `Error` 会以脱敏后的短消息反馈。

### 可恢复的统一发送

所有输入都使用 `send(content, options)`，支持多模态、引用、资料、原生回答、分支、回放与排队参数。SDK 默认生成 requestId；需要跨进程恢复的应用先保存自己的业务输入和 ID：

```ts
const input = { content: "制作报告", options: { requestId: crypto.randomUUID(), mode: "executing" as const } }
await savePendingRequest(input)
const receipt = await session.send(input.content, input.options)
const delivery = await session.getDelivery(input.options.requestId)
```

`send` 持续重试暂时失败和丢失的 ACK。同 ID 重试只接收一次；显式正文、资料或选项变化会被拒绝。`accepted` 表示 BA 已持久接收，不代表输入已消费或执行已完成；执行归属由 `getDelivery(requestId).executionId` 确认，终态由 `client.sessions.getRunResult(sessionId, executionId)` 读取。

`options.signal` 只停止本次本地等待，不进入序列化参数或幂等摘要。`dispose()` 释放会话并停止本地等待；`access_denied`（包括会话不存在）或 `license_denied` 表示当前无法继续提交。这些结果都不能否定先前未知的接收结果，也不会撤回 BA 输入。应用须保留原输入和 requestId，恢复后继续 `send` 或查询 `getDelivery`，不能换 ID 重发。查询 `unknown` 表示无法确认，`not_found` 表示未找到；回执保留至会话删除。

运行中默认补充当前执行；`queueWhenRunning: true` 等待后续执行。`queuePriority`（-100 至 100，默认 0）按高到低选择，同级保留队列顺序。`releaseNativeWait: true` 允许在没有显式原生答案待处理时结束已暂停执行的提问等待，随后执行这条输入，不会把它伪装为答案。`batchKey` 相同且执行选项兼容的普通输入可共享执行，每条仍有自己的 requestId、实际用户记录和消费证据；结果属于共享 execution，业务归属由调用方保留。带页面 app_context、引用、原生答案或独立分支/结果契约的输入保持单独处理。压缩期间照常接收，实际准入由 BA 决定。已排队输入可通过现有 version 操作编辑正文；原接收意图仍用于同 ID 重试，实际执行内容另有持久消费记录。`headless: true` 使用 BA 的 `submit_result` 契约。

页面 `attachApp.getContext` 是首次接收时冻结的派生快照，同 ID 重试不会覆盖。执行时读取的应用业务数据用 `contextSources` 声明已在当前会话注册的来源；provider 的 `getContext(arguments, context)` 通过现有应用 RPC 返回标准资料，由 ContextProjector 去重、生成 diff 并支持压缩恢复。原输入的时间、时区、对象及版本选择保持不变。`context.previous` 只包含该来源已被实际输入消费的资料 data；读取失败或仅写 Context 未消费输入都不推进游标。来源不可用时沿用既有 Unavailable 语义，既有值可能保留；诊断记录来源 ID 与固定错误码，不声称读取到了最新值。

公开类型为 `SendOptions`、`ContextSource`、`ContextAttachment` 和 `DeliveryReceipt`。旧 SDK 的独立准备、发送及入队入口已移除；服务端保留 deprecated `chat:send` 原协议，不提供版本协商。

匿名客户端不能读取 owner-only `configuration`，详情不返回 `env`。持链接者可以在共享沙盒执行代码，因此显式提供的环境变量会对该会话参与者可见；不要用它保存创建者的私人凭据。第一版不支持匿名 `app-dev`（软件工厂），也不提供同源 HTML 应用展示；文件可以下载查看。

匿名子客户端保留 `commandTransport`，并为匿名命令额外提供第四个可选参数 `{ anonymousSessionId }`。中间件应使用本次调用的 `send()` 保持匿名凭证，或按该范围使用专属通道；不能把命令转发到另一个账号连接。普通命令仍提供原来的三个参数。

### 消息附加资料

应用可通过 `SendOptions.contextAttachments` 提供消息级资料。`ContextAttachment` 的 `id`、`label`、可读纯文本 `content` 与可选 `data`、`files` 都绑定到该条消息，完整资料通过 Context 提供给模型，正文保持原文。资料不是系统指令。

```ts
const input = { content: '任务已完成', options: {
  requestId: crypto.randomUUID(),
  mode: 'executing',
  contextAttachments: [{
    id: 'receipt-1', label: '市场周报', content: '状态：已完成\n已验证交付。',
    data: { status: 'succeeded' },
    files: [{ name: '周报.html', session_id: workerSessionId, path: '周报.html' }],
  }],
} }
// 在网络提交前持久化业务输入，重试时复用原参数和 requestId。
await persist(input)
await session.send(input.content, input.options)
```

每条消息最多 20 份资料，ID 不重复，每份正文最多 64000 个 Unicode 字符，整个资料 JSON 最多 256 KiB，超限拒绝。文件沿用指定会话的鉴权与路径解析，不接受外部 URL；仅有 `name` 的文件显示不可用。带资料的可靠消息支持 `queueWhenRunning: false` 或「立即补充」；正文和资料一起交给当前运行，资料仍通过标准 Context 注入。资料与正文沿同一可靠输入消费。

## 连接器管理

`ConnectorDraft` 描述连接器名称、说明、可选地址和访问密钥。`client.connectors.list()` 读取本人可用的内置与个人连接器，`create({ display_name, description, url, bearer_token? })` 保存已有 Streamable HTTP MCP 服务。`update(name, draft)` 修改个人连接器信息或地址，`delete(name)` 删除个人包并撤销连接配置；内置包不允许编辑或删除。访问密钥经当前身份的请求体发送并由服务端加密保存，不回传明文。保存后通过 `read` / `connect` 的现有配置流程连接；修改包后需要重新连接。


## 后端应用共享连接

PA 等后端服务使用 `BladeApplicationClient`，全部用户共享按需建立的 `/api/app-channels/connect` WebSocket。心跳在这条物理连接上发送一次，同一连接上的工具注册共用它。
每个用户仍使用自己的 bearer token；REST 请求和会话权限按用户隔离。

```ts
const application = new BladeApplicationClient({ baseUrl: "http://ba:8020" })
const client = application.forUser(userId, { token: userToken })
const session = await client.hub.connect(sessionId)
// 服务退出时释放全部通道
application.dispose()
```

`forUser` 缓存同一用户的客户端；凭据更新调用该客户端的 `setToken`，退出调用 `logoutToken`。
`connectionCount` 返回当前已建立的物理连接数。重连恢复订阅和工具注册，业务命令与工具动作不重放。
`ApplicationUserTransport` 是该客户端注入 `BladeClientOptions.applicationTransport` 的传输契约。
普通 `BladeClient` 继续使用原有 Socket.IO 和工具连接。


### 应用提供的文本 Context

`SendOptions.contextAttachments` 中的资料可声明 `update_format: "snapshot" | "diff"`。
声明后 `id` 是当前会话内稳定的来源标识，`content` 是完整文本状态（推荐 Markdown），
runner 将其作为独立 Context 投影：内容不变不再注入，`diff` 由 Projector 对完整状态计算，
可见基线丢失时补完整快照。调用者不要传预先计算的 patch。
不声明该字段时仍是原有的消息级附件快照。业务处理成功游标由应用自行维护，Context 注入不表示业务已提交。

```ts
session.send("请处理新增工作", {
  contextAttachments: [
    { id: "work-directory", label: "工作目录", content: directoryMarkdown, update_format: "diff" },
    { id: "pending-work", label: "新增记录", content: pendingMarkdown, update_format: "snapshot" },
  ],
})
```

### 创建或修改连接器

`client.connectors.startGeneration({ connector?, onCreated?, initiator? })` 统一创建生成会话并发送带技能引用的可见消息，返回 `{ session_id, sent }`。`connector` 传已有连接器的名称与展示名表示修改；`onCreated` 仅用于宿主登记缓存、导航。`initiator` 默认 `sdk`，内置 Web 使用 `ui`，保留历史列表和通知语义。选定连接器的名称与展示名通过标准 Context 附件传递，用户消息保持固定，包内文字不会被提升成用户指令。SDK 在发送前调用回调，并释放自身的会话引用。生成结束仍需用户到设置里的连接器正式连接。

### Android 浏览器授权回传

BA/PA 安卓端在系统浏览器授权时使用 S256 PKCE。服务端接收原生端交回的一次性 code 后，需同时转交该请求的 verifier 和产品；普通网页弹窗不需要这两个字段：

```ts
await client.auth.exchangeCode({ code, state, clientOrigin, codeVerifier, androidApp: "pa" })
```

`state` 必须与发起请求时一致；PA 还须校验自身登录请求 cookie。访问令牌保存在自己的服务端，不能通过回调 URL 或网页消息转发。手机端回传及部署约定见仓库 `docs/specs/261026-android-browser-login/`。

### 原生提问和回答

`parseAskUserQuestion` 解析 `AskUserQuestion` 的工具参数或结果，返回 `AskUserQuestionData`。每个 `AskUserQuestionItem` 包含问题、`AskUserQuestionOption` 选项和可选多选标记。组件和后端共享这些定义，支持历史中的字符串选项与 `multi_select` 字段。

`formatAskUserAnswer` 根据问题及 `AskUserAnswerData` 生成用户可读文本；回答应送回原始会话和工具调用。`getState().askAnswers` 同时从实时事件和历史恢复已回答内容。回答也使用同一 `send`，并携带原问题的 tool_call_id。

```ts
const question = parseAskUserQuestion(toolCall.arguments)
if (question) {
  const answer = { selections: { 0: [1] }, custom: {} }
  const accepted = await session.send(formatAskUserAnswer(question, answer), {
    askUserAnswer: { tool_call_id: toolCall.id, ...answer },
  })
  // 只有 accepted.status === "accepted"，才能视为服务端已接收；消费和终态另行确认。
}
```

### 桌面系统浏览器回传

Electron 主进程负责临时监听 `http://127.0.0.1:<port>/auth/callback`，并用
`desktop_app=ba|pa`、`callback_uri`、`code_challenge`（S256）、`state` 和
`client_origin` 请求 `/api/auth/sdk/authorize`。平台和回调绑定不可省略或改写。
服务端通过 `auth.exchangeCode({ code, state, clientOrigin, codeVerifier,
desktopApp: "pa", callbackUri })` 换码；PA 的 PAT 留在服务端。
BA 桌面使用同源 `/api/auth/sdk/desktop-session` 建立自身 cookie 会话。
`auth.login()` 仍是普通浏览器的弹窗登录，不负责本机监听。

飞书初始授权的 `permission_template` 标明官方推荐清单来源；`permissions` 可包含尚无 SW 操作的推荐权限。`ConnectorPermission.template/category_name` 用于展示清单，`app_status` 与 `user_status` 分别表示应用开通和本人同意；未知不等于拒绝，也不能据此断言企业免审。授权范围不等于工具实现范围。


`client.llm`（`LlmResource`）提供单次 `chat.completions.create` 调用，输入 `ChatCompletionRequest`、返回 `ChatCompletion`；返回的工具调用只作为数据交给调用方处理。

## 托管连接契约

`client.connectors` 的连接声明支持 `browser`、`device`、`managed`。`browser` 仍在用户沙盒打开登录页；`managed` 表示由部署绑定的 SW 管理认证，包内 url 为空，不要调用 `startBrowserAuthorization`。通过 `authorization(name)` 获取公共连接状态，通过 `authorize(name, "credentials", undefined, {email, authorization_code})` 提交卡片凭据并启用邮箱。凭据只透传给 SW，不进入 View、聊天或持久化状态；PAT 由 BA 服务端用于访问 SW。

`push_identity` 是 SW 提供的公开事件身份，`reference_scope` 用于保留查询或文件来源，均不含凭据。飞书继续携带 app_id，邮箱只有 connection_id；不要替旧引用补当前来源，也不要为邮箱虚构应用编号。文件仍用鉴权的 `uploadFile` / `downloadFile`，不能直接请求 SW 或采信任意下载 URL。邮箱当前只交付通道与类型，品牌包、授权页面、共享连接 UI 及 PA 推送随后续任务切换。

### 撤销应用提供的会话上下文

带 `update_format` 的 `contextAttachments` 按稳定 `id` 更新会话 Context。
本轮未提供某个 ID 表示沿用原状态；下线来源时必须显式撤销：

```ts
await session.send("继续处理", {
  contextAttachments: [{ id: "app:board", label: "工作摘要", content: "", action: "remove" }],
})
```

撤销不能同时携带正文、数据、文件或 `update_format`。BA 持久保存撤销结果，
压缩和恢复不再注入旧快照，原始历史仍可查看。普通快照（包括撤销前已经排队的快照）不会重新启用已撤销的来源。
需要重新启用时，用新请求显式提供 `action: "restore"` 和同一 ID 的完整快照
（`update_format: "snapshot"` 或 `"diff"`）。可靠请求重试应复用原 `requestId`，不能换 ID 重发。

BA 默认提供内置定时任务。应用自行管理定时安排时，可在声明式会话的 `config.disableTools`（或 SDK profile 的 `disableTools`）传入 `["platform:schedule"]`；底层创建与配置更新请求使用 `disable_tools: ["platform:schedule"]`。该配置隐藏 BA 定时工具并阻止调用，不影响应用自己的定时安排，也不会停止已有 BA 任务。

### 连接器说明书与使用规则

`client.connectors.guide(name)` 读取当前可用连接器的说明书；飞书包内的结构化设置定义为 `ConnectorQuestionnaire`，位于响应的 `questionnaire` 中；可传第二参数 `{signal}` 取消读取。断开后不可读。

`client.connectors.rules(name)` 返回 `ConnectorRules`，其中 `groups` 为 `ConnectorRuleGroup[]`；`ConnectorRuleValue` 为 `"allow" | "off"`。使用 `client.connectors.updateRules(name, {send: "off"})` 按组部分更新，返回最新完整视图；恢复默认时提交该组的 `default`。设置按当前用户跨会话保存，不改变服务授权。

关闭后调用立即被拒绝，本轮搜索缓存允许保留，下一轮执行反映新设置。存量 `ask` 读取为启用，不回写；未保存的删除组默认关闭，其余组默认启用。未知组或无效值会拒绝整个更新。

### 连接器推送设置

`client.connectors.pushSettings(name)` 返回 `ConnectorPushSettingsResult`：`available:false` 是未配置服务或未绑定托管连接等正常能力缺失；`available:true` 包含 `ConnectorPushSettings`。其中每条 `ConnectorPushSetting` 的 `options` 由服务提供，界面按返回值展示；`next_push_at` 只是预计汇总窗口截止，不保证送达，实时档不展示汇总时间。

`client.connectors.setPushSettings(name, {group_digest: "1h"}, {expectedConnectionId})` 部分更新频率；飞书也可独立提交 `{ack_reaction:true}`，省略字段保持原值。`ack_reaction_available` 只读，表示机器人回应表情的能力，false仍可保存偏好。开关只适用于私聊机器人/群@机器人，由网关以机器人身份先回表情，不改用户授权或工具规则。凭据由BA保存，宿主通过BladeClient调用。


### 输入来源

沙盒运行凭证不能写入连接器能力开关和推送设置；可信应用后端应先核验本次持久输入确实来自所有者本人。飞书私聊本人身份以当前办公连接提供的 `owner_open_id` 与平台发送人相等为准，字段缺失时按外部输入处理。

`client.actionOrigins.bind` 是可信应用后端的一次性根快照登记与输入绑定接口：输入携带不可变 trigger ID 的扁平列表，可同时提供 `ActionOrigin` 快照，不含父链或历史。委派、回执和回答保留来源，material 仅为触发消息的短摘录。`ActionPlace` 的名称仅供展示。沙盒运行凭证不能登记本人来源。

### 百变包与界面清单

`client.profile.get()` 读取服务端合成的账号清单；宿主按 `regions` 选择自己支持的组件，不在浏览器里重新叠加布局。`client.profile.onChanged(refresh)` 返回取消订阅函数，并在重连后通知宿主刷新。`client.packs.list()` 列出成员可见的皮肤，`file(name, path)` 使用同一鉴权身份读取已启用包的页面。包页面由宿主使用隔离 iframe 承载。内置 Web 提供页面与设置入口，扩展和嵌入 SDK 暂不显示包页面。


`client.styles.list()` 返回成员可选的皮肤，包含当前状态、单位默认标记及来源。统一皮肤时只返回指定皮肤且 `locked` 为真，`select(name)` 返回 409。解除统一后恢复成员之前的选择。`client.styles.reset()` 回到单位默认皮肤并清除此皮肤的小改动。`client.packs.reset()` 只清除当前皮肤的小改动。`client.packs.applyLayout(ops)` 可隐藏或恢复 `profile.adjustments` 中的单位开放入口，包括皮肤收起的入口。单位关掉的入口不在列表中。首页固定进入对话页。

管理员可通过 `client.admin.unit` 读取单位设置、保存部分表单、暂停与恢复，或导出和导入 `blade-unit/1` 文件。保存时将读取到的 `version` 传给 `patch(fields, version)`，遇到 409 后重新读取。调用 `previewImport(file)` 读取差异并由管理端确认后，再调用 `import(file)` 应用。单位文件包含底版、上传的皮肤和小程序。

单位底版的 `components` 可声明外链和快捷按钮，`layout` 的 `set` 可更改入口展示。外链只在新标签页打开。快捷按钮支持 `new_chat`（预填或发送）和 `open`，可放在导航或输入框。皮肤和小程序的同类声明只进入预览的忽略项。

管理员使用 `client.admin.styles.preview(file)` 预览皮肤的隐藏入口、外观和忽略项，确认后调用 `upload(file)` 安装。可通过单位设置保存不可选名单，或调用 `remove(name)` 移除单位上传的皮肤。从文件读取时，可把原始 JSON 文本传给上述预览和写入方法，由服务端检查格式和重复字段。

SDK 的 `UnitResource` 与 `UnitStylesResource` 分别负责底版和皮肤管理。`UnitOverview` 包含当前设置与 `AdminSkinSummary` 列表。`UnitPatch` 与 `UnitLocks` 描述可保存的字段和锁定状态。`UnitDelivery` 是交付文件，`UnitPackageFile` 是带清单和素材的皮肤包。`UnitImportPreview` 按类别返回 `DeliveryChanges`，`SkinUploadPreview` 描述单个皮肤的安装预览。`SkinHiddenGroup` 按区域组织皮肤隐藏的界面入口。

`ProfileChangedPayload` 是实时通知的载荷。个人变更可带 `version`，单位变更带 `scope: "unit"`，可附带触发请求的 `unit_change_origin` 供客户端去重。连接恢复时，`profile.onChanged` 会调用订阅函数以补拉当前状态，此时不提供事件载荷。

`client.packs.emitEvent(name, {type, payload, dedupe_key})` submits an event for the authenticated account; `event(name, id)` reads its durable status (`PackEvent`). A `delivered` status means consumed by the reliable input queue, not execution completed. `hookKey(name)` returns the public URL and whether a key exists; `hookKey(name, true)` rotates it and returns the new key once. `clearSimulated(name, collection)` only deletes records explicitly marked `simulated: true`, keeping conversations and formal records. See [Pack pages](docs/pack-pages.md) for iframe actions.


`HomeSettings` 描述单位底版和生效界面中的首页展示模式、精选技能和案例顺序。未提供该字段时，内置 Web 显示场景。会话列表 `listSessionsPaginated` 可传入 `sort: "activity"`，按最近活跃顺序分页并保留置顶项。

`ProfileResource` 与 `PacksResource` 分别提供上述清单和包操作；`PackProfile`、`ProfileComponent` 描述最终界面，`PackManifest`、`PackLayoutOperation` 和 `InstalledPack` 描述保存/安装的数据形状。完整字段见同目录生成的 `public-api.md` 与 `src/resources/profile.ts`。


### 沙盒浏览器能力策略

`BrowserCapability` 区分管理员允许使用浏览器与 Chrome 当前是否运行。`getBrowserCapability(client, sessionId)` 仅读取 BSS 的最终策略，不创建或唤醒沙盒；`enabled=false` 时应隐藏浏览器入口、卸载活动面板并停止健康/标签查询及画面重连。

```ts
import { getBrowserCapability, BrowserDisabledError, isBrowserDisabledError, BROWSER_DISABLED_CODE } from "@blade-hq/agent-client"

const capability = await getBrowserCapability(client, sessionId)
if (!capability.enabled) throw new BrowserDisabledError(capability.source)
```

`BrowserDisabledError.code` 为 `BROWSER_DISABLED_CODE`（`BROWSER_DISABLED`），`retryable=false`。`isBrowserDisabledError(error)` 也识别 BA 透传的终端禁用消息；它不是登录失败，不应触发 token 修复、浏览器唤醒、安装或重复重试。能力重新允许后只恢复入口，实际使用时才启动 Chrome。该策略不限制独立 HTTP 搜索、文件或终端功能。

### 平台能力快照

`client.capabilities` 是 `CapabilitiesResource`。`await client.capabilities.get({ signal })` 返回 `CapabilitySnapshot`：`status` 为 `known` 或 `unknown`，`capabilities` 为能力 key 列表，`expires_at` 为绝对有效期。空的 known 列表表示未开通，unknown 表示暂时无法确认；不能把过期的 allow 当作当前授权。资源服务在实际调用时仍会校验资格。

Pack profiles can include navigation components of kind `link` and controls of
kind `action`. Links open HTTP or HTTPS URLs in a new tab. Actions use the
`PackAction` type for `new_chat` and `open`. The host owns how
these components are presented and invokes its existing conversation flow.

A `UnitPatch` can include a `files` map of image paths to base64 strings.
Use `null` to remove an image from the new package version.

`UnitOverview.navigation_migration` is an optional notice displayed after the
deployment's legacy navigation was imported into a unit package.

`UnitLibraryResource.upload` and each entry in `UnitOverview.library` can
return `warnings` from the style manifest.

### 包页面与对话

包页面在沙盒里通过 `blade:pack:request` 发起请求。宿主用 `attachPackPageBridge` 绑定包和 iframe，并可提供 `PackPageSessions` 里的 `create`、`send` 和宿主的 `openPage`。发送适配器通过宿主正常的 `AgentSession.send` 链路提交，收到中止信号时停止等待和重试。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `session.create` | `tag?`、`title?`、`message?`、`request_id?` | `{ session_id }`，同一标签复用已就绪的对话 |
| `session.send` | `session_id`、`message`、`request_id?` | `{ accepted: true }`，输入已被发送链路接受，执行结果可用 `session.status` 查询 |
| `session.status` | `session_id` | `{ state, title, tag?, last_reply? }`，`tag` 只包含该包已有的显式对话标签，响应类型为 `PackSessionStatus` |
| `session.open` | `session_id` | `{ session_id }`，同时打开原生聊天 |
| `nav.open` | `target` | `{ opened: true }`，目标为宿主允许打开的组件 ID |

使用 `request_id` 时，包页面应保存这个键和原始输入，并在页面重载或回包丢失后原样重试。键最多 128 个 Unicode 字符。内置 Web 将账号和包纳入键的作用域，再交给共享发送链路。自定义宿主的 `PackPageSessions.send` 收到原始键作为第四个参数，也应按账号和包固定 `AgentSession.send` 的 `requestId`。无标签的 `session.create` 使用这个键派生私有标签。包页面提交的是普通消息，内置 Web 按会话已持久化的模式执行，原生提问等待结束后才继续消费队列。

`blade:pack:context` 消息的 `session_id` 只包含服务端确认归属当前账号和包的对话，无法确认时为 `null`。宿主可通过 `postPackPageContext(client, frame, pack, sessionId, signal)` 推送，并在切换对话或卸载页面时取消旧查询。`session.send`、`session.status` 和 `session.open` 对归属范围外的对话统一返回「对话不存在」。

管理员可通过 `client.admin.miniapps.preview(file)` 查看小程序的新增入口、数据表、助手身份、自动触发和忽略项，随后用 `upload(file)` 安装或更新。开放状态和顺序通过 `client.admin.unit.patch({ miniapps }, version)` 保存。移除保留对话和业务数据。成员用 `client.packs.setMiniappHidden(name, true)` 关闭该入口和针对自己的自动触发，传 `false` 恢复。

`UnitMiniappsResource` 的上传预览返回 `MiniappUploadPreview`，包含安装提示和忽略项。`PackProfile.miniapps` 使用 `MiniappSummary` 表达当前成员的可用入口和隐藏状态。


### 小程序开放接口

宿主把 profile 中的小程序 `permissions` 和 `permission_catalog` 传给 `attachPackPageBridge`。解析后的条目使用 `PackPermission`。适配器 `PackPageSessionEvents` 接入宿主会话终态。订阅时提供的 `hasSubmitted` 在当前页面发送被接受后返回 true，适配器可转发之后送达的实时或续传终态，并按执行 ID 去重。页面收到 `PackPageSessionFinished`。

页面可用 `PackPageMethods`、`PackPageRequest` 和 `PackPageResponse` 为消息收发提供类型。独立类型包括 `PackPageApiRequest`、`PackPageApiResponse`、`PackPageCompletionRequest`、`PackPageRecordUpsert` 和 `PackPageRecordDelete`。接口清单、可复制的桥接脚本和样例见开发指南。 [小程序开发指南](../../../docs/guides/miniapp-development.md)
