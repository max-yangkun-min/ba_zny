# @blade-hq/agent-react

Blade Agent 的 React 绑定：`BladeProvider` + `useAgentSession` + 开箱即用的 `ChatView` 聊天界面。支持 React 18 与 19（CI 两个版本 matrix 验证）。

```bash
pnpm add @blade-hq/agent-client @blade-hq/agent-react
```

TypeScript 消费者需要开发依赖 `@types/node`：底层 arktype 的声明使用 Node `buffer.File` 类型。若显式配置 `compilerOptions.types`，需包含 `node`；这是类型检查环境要求，浏览器运行时不因此依赖 Node。React 使用者还需对应版本的 `@types/react` / `@types/react-dom`。

默认装到的是当前长期支持版（LTS），厂内离线交付按它开发。要跟两周一发的公网版本，改用 `@next`。

最稳妥的做法是先读目标 Server 的 `GET /api/version`，按返回的版本号在 `package.json` 里钉死——NPM 的 `latest` 不一定和目标环境跑的版本一致。

> 注意两个包都要装：`agent-client` 是运行时依赖，只装 `agent-react` 在 pnpm 下会直接报错。

## 快速开始

```tsx
import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider, ChatView } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.full.css"

const client = new BladeClient({ baseUrl: "https://blade.example.com" })

export function App() {
  return (
    <BladeProvider client={client}>
      <ChatView />
    </BladeProvider>
  )
}
```

- 不传 `sessionId` 自动创建新会话；未登录时 `ChatView` 自己渲染登录按钮（弹窗授权，见 agent-client 的 `client.auth.login()`）。
- 同一 `BladeProvider` 下可以放多个 `ChatView`，各自独立会话、互不干扰。

## BladeProvider

只负责 client 级共享（一条 Socket 连接、一份鉴权），不含任何全局状态。

```tsx
<BladeProvider client={client}>{children}</BladeProvider>
```

Props 见 `BladeProviderProps`；在 Provider 外调用本包任何 hook 都会抛错。

### 宿主动作（host）

聊天界面里有些动作只有宿主知道怎么做：在工作区打开文件、打开预览、跳到另一个会话或项目、上传附件、列出可提及的技能和知识库。把它们作为 `host` 传进来（类型 `BladeHost`，附件与清单条目见 `HostAttachment`、`HostCatalogItem`）：

```tsx
const host: BladeHost = {
  openSession: (sessionId) => navigate(`/chat/${sessionId}`),
  openWorkspaceFile: ({ sessionId, path }) => openFile(sessionId, path),
}

<BladeProvider client={client} host={host}>{children}</BladeProvider>
```

每个动作都可选：**没提供的动作，对应的按钮和菜单项不显示**。`host` 请传稳定引用（模块常量或 `useMemo`）。

已发送消息的技能标签支持 `BladeHost.resolveSkillName(skillId)`。宿主可从技能目录缓存返回显示名，缺少缓存时使用消息携带的名称或技能 ID。自定义消息气泡可复用 `UserMessageText`，传入 `text`、可选 `skillRefs` 和 `renderText` 正文渲染函数。

## useBladeClient

```tsx
const client = useBladeClient() // 当前 Provider 的 BladeClient
```

## useAgentSession

自建 UI 的入口：连接（或创建）会话并订阅其状态，内部使用 `useSyncExternalStore`。

```tsx
const { session, state, error } = useAgentSession(sessionId, {
  createOptions,        // 不传 sessionId 时的建会话配置（UseAgentSessionOptions）
  onSessionCreated: (id) => saveSomewhere(id),
  onSessionConnected: (session) => session.on("toolResult", handleResult),
})

state?.messages     // ChatMessage[]，直接渲染
state?.isStreaming  // 是否正在流式回复
await session?.send("你好")
```

`send()` 在服务端接受消息后返回 `true`；整理中或其他冲突被拒绝时返回 `false`，内置 `ChatView` 会保留输入内容。

返回值见 `UseAgentSessionResult`。语义要点：

- 优先级：`sessionId`（连接既有会话）> `createOptions`（按配置新建）> 默认新建。
- 自动创建只发生一次（含 React StrictMode 双跑）；创建出的 id 通过 `onSessionCreated` 交还，重挂载时把它作为 `sessionId` 传回即可复用会话。
- 必须覆盖连接窗口内事件时，用 `onSessionConnected` 在历史加载和房间订阅开始前完成订阅，并返回取消订阅函数。
- 同一 `sessionId` 的多次调用复用同一 `AgentSession` 实例（引用计数）；卸载后延迟释放，路由抖动不会断连。

## useReplay

会话回放（演示 / 彩排）：拿一个已经聊完的会话当素材，重现当时的回复和工具调用，
**完全不调用模型**。

**进入回放是"派生一个新会话"，不是把当前会话切模式**：`startReplay()` 返回的是新会话
的 id，拿它去渲染（`<ChatView sessionId={newId} />` 或自己 `connect`）才进入回放。源会话
原样不动。连上之后也不会自动播——用户照着源会话的问题问，才逐句重现。

同一个 hook 覆盖两种身份——传进去的会话既可能是准备被回放的**源会话**，也可能是**回放中**的会话：

```tsx
// —— 源会话页面：提供"开始回放"入口 ——
const { session: sourceSession } = useAgentSession(sourceId)
const source = useReplay(sourceSession)

source.canReplay        // false 时 source.unsupportedReason 可直接展示
const replayId = await source.startReplay(5)   // 返回**新建的**回放会话 id，路由过去

// —— 回放会话页面：状态与控制 ——
const { session: replaySession } = useAgentSession(replayId)
const replay = useReplay(replaySession)

replay.isReplay         // 是不是在回放
replay.speed            // 当前倍速
replay.canControl       // 改回放是 owner 专属；分享出去的只读会话为 false
replay.mismatch         // 输入和录制对不上时的待决策项
await replay.setSpeed(2)
await replay.exitToAutonomous()                // 退出回放，之后真的运行
```

配套两个组件，直接接上 `useReplay()` 的返回值即可：

```tsx
<ReplayBar
  isReplay={replay.isReplay}
  speed={replay.speed}
  canControl={replay.canControl}
  onSpeedChange={(s) => void replay.setSpeed(s)}
  onExit={() => void replay.exitToAutonomous()}
/>
<ReplayMismatchPrompt mismatch={replay.mismatch} />
```

返回值见 `UseReplayResult`，冲突项见 `ReplayMismatch`，组件属性见 `ReplayBarProps` /
`ReplayMismatchPromptProps`。

只读身份（分享链接打开的会话）仍然会显示「回放模式」——这是会话事实，藏起来会让分享出去的
回放看着像真实运行；但倍速和退出会被禁用，因为服务端的 `PATCH` 是 owner 专属。

**`ChatView` 已经自带这一整套**——用它打开回放会话，状态条、倍速、退出、冲突卡片都在，
不用自己接。下面这些 API 是给自建 UI 用的。

**注册即接管**：底层的 `replayMismatch` 只交给最先注册的处理器。调用 `useReplay()`（或用
`ChatView`）就意味着由它接管冲突；两者都不用则维持 SDK 默认行为——静默转为真实运行。

回放状态本身住在 `SessionState.replay` 里，本 hook 只是它的 React 绑定。非 React 宿主
（Vue、Svelte、自建 UI）直接订阅快照即可，不需要这个包，用法见
[agent-client 的会话回放章节](../agent-client/README.md#会话回放演示--彩排)。

## ChatView

完整聊天界面：消息列表（Markdown、代码高亮、工具调用、提问卡片）+ 输入框 + 连接状态条 + 登录引导。

`ChatView` 固定使用普通展示模式。产品内置 Web 的精简/开发者模式不属于 SDK 公共能力，
因此没有 `renderMode` 等切换属性。

```tsx
<ChatView
  sessionId={id}                       // 可选；不传自动建会话
  createOptions={{ intent: "..." }}    // 自动建会话时的配置
  onSessionCreated={(id) => ...}       // 自动创建的会话 id 交还调用方
  onSessionReady={(session) => ...}    // 会话实例就绪（页面协作高级用法）
  commands={{ "map.highlight": (data) => map.highlight(data) }}  // 智能体 → 页面指令
  onFollowupInteraction={(event) => analytics.capture(event.type, event)} // 厂商无关交互回调
  placeholder="输入消息..."
  classNames={{ root: "...", banner: "...", messages: "...", input: "..." }}  // ChatViewClassNames
  renderers={{ toolCall: (info) => <MyToolCard info={info} /> }}              // ChatViewRenderers
  slots={{ header: <MyHeader />, emptyState: <MyEmpty />, footer: <MyTip /> }} // ChatViewSlots
/>
```

全部 props 见 `ChatViewProps`。样式说明：

`ChatView` 会在输入框上方显示当前计划。短线性任务显示进度条，规划草稿、分阶段或并行任务直接显示流程图。点击标题可以展开，草稿可在图中确认执行。历史记录可展开查看当时的快照。

`selectPlanPresentation(plan)` 提供相同的布局判定。可选的 `planAgentActions` 让宿主按会话提供绑定执行的查询和只读查看入口，类型为 `PlanAgentActions` 和 `PlanAgentExecution`。旧版 `update_plan` 的渲染器和历史进度继续可用。

`ChatView` 可通过 `connectorSections={{ computers: false }}` 隐藏连接器弹层中的电脑分区，宿主提供的手机分区也会一起隐藏。其余可配置分区为 `plugins` 和 `accounts`，省略时沿用宿主设置。参数类型为 `ConnectorSections`。

`CaseDemoPlayer` 的 `CaseDemoPlayerProps` 接收已发布快照的 `events`。每条 `CaseDemoEvent` 含 `role`、`content` 和可选 `step`。它支持暂停、重播和倍速，使用本地事件数组，无需会话或 SDK 客户端。

`onFollowupInteraction` 使用 `FollowupInteractionEvent`，覆盖下一步建议展示/采纳、成果展示/打开/下载以及结果评分。SDK 不内置分析服务；宿主回调抛错也不会中断用户点击或下载。
文件成果以文件名为文本的标准下载链接展示；Vue / 纯 HTML 使用的 `<blade-chat>` 与 `ChatView` 行为一致。

- 必须引入一份样式，按宿主有没有 Tailwind 二选一：
  - **`style.full.css`**（默认选它）：CSS 变量、容器查询、Markdown 排版等兜底 + 编译好的 Tailwind 产物，自包含，宿主没装 Tailwind 也是完整视觉。
  - **`style.css`**：只有兜底那部分（Tailwind 类表达不了的规则），**不含主题变量**。宿主自己装了 Tailwind、且 `content` 配了扫描 `node_modules/@blade-hq/agent-react` 时用它，可以少一份重复 CSS；主题变量（下面「CSS 变量清单」）与 `bg-popover` 这类语义色工具类要由宿主自己提供。选错不会报错，只是布局、配色、工具块和思考块会退化成裸 HTML——组件的视觉本来就只定义一次，都在它的 Tailwind 类上。
  - 两份都用同一套层序 `@layer properties, theme, base, components, utilities, blade-chat-overrides;`（在 `src/scoped-preflight.css` 里声明一次；`properties` 是 Tailwind 的 `--tw-*` 初始值层，必须排在最前）。兜底规则在 `components` 层；Tailwind 工具类在 `utilities` 层；SDK 里那几条**必须压过自己工具类**的规则（窄容器里放宽用户消息、移动端聚焦不缩放、Markdown 与代码块排版）在最后一层 `blade-chat-overrides`（名字带 SDK 前缀，避免宿主已有的同名层把全局层序定到别处）——放进 `components` 会被同元素的工具类盖掉，等于没写。**宿主写的普通 CSS 不分层，按层序赢过这里所有层，与加载顺序无关，也不需要 `!important`**：这是「接入方覆盖必胜」的实现方式，改 `src/style.css` 时不要把规则挪出这两层。
  - 两份都不含 Tailwind preflight 这类全局 reset，引入后不会影响宿主页面自己的排版；组件需要的那点重置限定在 `.blade-chat` 子树内（见 `src/scoped-preflight.css`）。Shadow DOM 版（`<blade-chat>`）不受此限，它注入的是带 preflight 的完整产物。
- 颜色走 CSS 变量，可整体换肤；深色页面要在聊天根节点或它的祖先元素上写 `data-theme="dark"`（或给 `ChatView` 传 `theme="dark"`），否则拿到的是默认的浅色变量。
- `renderers.toolCall` 返回 `null` 时回落到默认工具卡片。
- **内边距按容器宽度伸缩**，嵌进窄侧栏（300–400px）时会自动收窄，不看浏览器视口。代价是聊天容器需要有确定宽度——放在 flex/grid 里被拉伸，或显式给宽度都可以；放进 `width: fit-content`、`inline-flex` 这类由内容决定宽度的父容器会塌缩。

## 纯 LLM 模式（不建会话）

有些应用只要「一问一答」——分类、改写、总结，不需要智能体、不需要会话、也不需要用户登录
Blade。这时把 `ChatView` 切到 `mode="llm"`，界面完全一样：

```tsx
<ChatView />                                                  // 默认：智能体模式，行为不变
<ChatView mode="llm" llm={{ baseURL: "/api/llm", model }} />   // 切成纯 LLM
```

**协议就是 OpenAI 的**：`POST {baseURL}/chat/completions`，`stream: true`，读
`choices[0].delta`。任何 OpenAI 兼容实现（Blade 网关、vLLM、Ollama、OpenAI 本身、你自己的
透传代理）都能直接接，不用为这个组件专门写后端。

**密钥默认不进浏览器**：把 `baseURL` 指向自己后端的一个路径，后端补上 `Authorization` 再原样
转发即可（协议是标准的，这个代理就是纯转发）。确实要前端直连时才传 `apiKey`——只适合受控内网、
演示，或密钥本身就属于当前用户的场景。

**模型服务地址和模型名别写死**，用 `client.models.list()` 拿，各部署端口不一样：

```tsx
const { baseUrl, defaultServiceModel, models } = await client.models.list()

// 后端透传（推荐）：baseURL 指向自己的路径，模型名仍然要用 defaultServiceModel
<ChatView mode="llm" llm={{ baseURL: "/api/llm", model: defaultServiceModel }} />

// 浏览器直连：仅当 baseUrl 对浏览器也可达时
<ChatView mode="llm" llm={{ baseURL: baseUrl, model: defaultServiceModel, apiKey }} />

// 让用户选模型时，过滤掉不在这个服务上的
models.filter((m) => m.serviceModelId)
```

**模型名要用 `defaultServiceModel` / `serviceModelId`，不是 `default` / `id`。** 后者是平台内部
标识，平台接了多个模型服务时形如 `provider-xxx::deepseek-v4-flash`，发给模型服务只会得到
「模型不存在」。`baseUrl` 同理是服务端视角的地址，平台常配成 `http://127.0.0.1:30000/v1`，
那是给自己后端转发用的，不能直接丢给浏览器。

**工具调用走 OpenAI 标准的多轮流程**，不需要任何私有扩展：声明 `tools`，在 `onToolCall`
（收到 `LlmToolCall`）里执行——通常就是调你自己应用的同源接口——返回值会作为
`role: "tool"` 消息回喂给模型，直到它给出最终回答或达到 `maxToolRounds`（默认 4）。
每一轮工具调用都会渲染成和智能体模式一样的工具卡片。

```tsx
<ChatView
  mode="llm"
  llm={{
    baseURL: "/api/llm",
    model,
    system: "你是订单助手",
    tools: [{ type: "function", function: { name: "query_orders", parameters: schema } }], // ChatCompletionTool
    onToolCall: async ({ name, arguments: args }) => {
      if (name !== "query_orders") throw new Error(`没有这个函数：${name}`)
      // 参数是模型生成的不可信输入：先校验类型，再用 URLSearchParams 拼，
      // 直接塞进查询串的话，一个 `李航&limit=all` 就能多带出参数
      const { owner } = JSON.parse(args || "{}")
      if (typeof owner !== "string") throw new Error("owner 必须是字符串")
      const query = new URLSearchParams({ owner })
      const resp = await fetch(`/api/orders?${query}`)
      if (!resp.ok) throw new Error(`订单接口返回 ${resp.status}`)
      return resp.json()
    },
  }}
  onLlmReady={(handle) => setChat(handle)}   // LlmChatHandle：insertText / send / reset
/>
```

### 让用户自己改模型服务地址

传 `advanced` 就在输入框上方多一行「高级设置」（默认收起），用户可以改模型服务地址和模型名；
改过之后会显示「已自定义」，也能一键恢复默认。不传就一个节点都不渲染。

```tsx
<ChatView mode="llm" llm={{ baseURL: "/api/llm", model, advanced: true }} />
<ChatView mode="llm" llm={{ baseURL: "/api/llm", model, advanced: { apiKey: true, storage: "memory" } }} />
```

`advanced` 对象可细调：`baseURL` / `model` 各自能不能改（默认都能）、`apiKey` 要不要
出现（**默认不出现**，打开意味着密钥存在浏览器里，只适合受控场景）、`storage` 是记住选择
（`local`，默认）还是只在本次有效（`memory`）、`storageKey` 自定义存储键。用户改了会回调
`llm.onOverrideChange`，宿主想自己也记一份时用。

其余可选项见 `LlmChatOptions`：`headers`、`historyTurns`（默认 12 轮）、`temperature`、
`extraBody`、`fetchImpl`。

纯 LLM 模式不做会话持久化、文件上传、提问卡片、记忆和检查点——那些是智能体协议的能力，
需要就用默认模式。

## MarkdownContent

单独渲染一段智能体消息 Markdown（含代码复制按钮、XSS 消毒；HTML 经 sanitize 白名单处理，不接受任意 raw HTML）：

```tsx
<MarkdownContent>{markdownText}</MarkdownContent>
```

传 `sessionId` 时，正文里相对路径的图片按该会话工作区里的文件解析：

```tsx
<MarkdownContent sessionId={sessionId}>{markdownText}</MarkdownContent>
```

## McpAppCard

独立渲染一张标准 MCP Apps 卡片（按需懒加载，不增加首屏体积）。`ChatView` 默认已内置消费；自建时间线或宿主页面可直接渲染 `McpAppCard`（属性类型为 `McpAppCardProps`），并通过 `onMessage`（参数类型为 `McpAppMessage`）接收应用发回的草稿消息。

直连 BA 时传入 `sessionId`、`sourceId`（默认复用 `BladeProvider` 的 `BladeClient`）；后端代理宿主（如不向浏览器暴露 BA Token 的独立应用）可注入自定义 `McpAppTransport`：

```tsx
<Suspense fallback={null}>
  <McpAppCard sourceId={cardId} transport={hostTransport} onMessage={handleAppMessage} />
</Suspense>
```

## 选择模型

SDK 的 ChatView / `<blade-chat>` 不内置模型选择器（默认用后端配置的模型）。指定模型有两种方式：

- **建会话时指定**（React）：`<ChatView createOptions={{ model: "..." }} />`
- **`<blade-chat>` 属性**（纯 HTML / Vue）：`<blade-chat base-url="..." model="..."></blade-chat>`
- **自建 UI 时逐条覆盖**：`chat.send(text, { model: "..." })`

可用模型清单由后端提供，接入方对照后端 Swagger（`<baseUrl>/docs`）自行获取。

## 样式定制

默认是浅色主题。四个层次，按需选用：

1. **深浅主题**：`<ChatView theme="dark" />` / `<blade-chat theme="dark">` 切内置深色，不传或 `"light"` 为浅色。宿主已经在祖先元素上写了 `data-theme="dark"` 时不用传，`ChatView` 会跟着变。`<blade-chat>` 渲染在 Shadow DOM 内，页面上的 `data-theme` 对它无效，只认 `theme` 属性。

2. **CSS 变量换肤**（React 与 `<blade-chat>` 通用）：所有颜色走 `--primary`、`--background`、`--muted` 等变量（完整清单见下面的「CSS 变量清单」，默认值随 `style.full.css` 与 `blade-agent.js` 一起提供，和内置 Web 是同一套取值）。页面直接覆盖即可穿透 Shadow DOM：

```css
blade-chat { --primary: 262 83% 58%; height: 640px; }
```

3. **classNames props**（React）：`ChatView` 的 `classNames` 把自定义 class（含你自己构建的 Tailwind 工具类）挂到各个区块上，见 `ChatViewClassNames`。SDK 内部用 `cn`（clsx + tailwind-merge）拼接，你传的类在最后一个参数，所以 `classNames={{ chatInputRoot: "p-0" }}` 会直接盖掉组件内部的内边距，与 CSS 加载顺序无关：

```tsx
<ChatView
  sessionId={id}
  classNames={{
    root: "h-[640px] rounded-2xl border",
    userMessage: "[&_.blade-chat-user-bubble]:bg-sky-100",
    assistantText: "text-[15px] leading-7",
    chatInputRoot: "px-2",
    chatInputInner: "max-w-4xl",
  }}
/>
```

4. **内嵌 `<style>` 与 `::part`（纯 HTML / Vue）**：`<blade-chat>` 的直接 `<style>` 子元素会被注入 Shadow DOM、排在内置样式之后，可用 `.blade-chat-*` 类名做任意深度定制；每个主要区块同时带一个与锚点同名的 `part`（`blade-chat-user-bubble` → `part="user-bubble"`），页面外层用 `::part()` 也能选到它：

```html
<blade-chat base-url="...">
  <style>
    .blade-chat-user-bubble { background: #eef2ff; }
    .blade-chat-thinking { font-size: 15px; }
  </style>
</blade-chat>
```

```css
blade-chat::part(user-bubble) { background: #eef2ff; }
blade-chat::part(input-toolbar) { gap: 12px; }
```

### classNames 覆盖哪些区块

`classNames` 是便利功能，键名跟随组件结构，不冻结；需要稳定抓手时用下面的锚点类名或 `part`。

| `classNames` 键 | 落点（锚点） |
| --- | --- |
| `root` | 聊天根容器（`.blade-chat`） |
| `viewerBanner` | 查看分享会话时的只读提示条 |
| `messageListRoot` | 消息区（`.blade-chat-messages`） |
| `messageListViewport` | 消息区滚动内容，管内边距（`.blade-chat-messages-scroll`） |
| `messageListContent` | 消息内容列，管居中与最大宽度（`.blade-chat-messages-content`） |
| `messageListInner` | 内容列里逐轮排列的容器，管轮次间距 |
| `emptyState` | 空状态（`.blade-chat-empty`） |
| `userMessage` | 用户消息行（`.blade-chat-user-row`） |
| `errorMessage` | 消息流里的出错块（`.blade-chat-error-row`） |
| `assistantTurn` | 一轮助手回复（`.blade-chat-assistant-turn`） |
| `assistantText` | 助手正文（`.blade-chat-assistant-text`） |
| `toolCall` | 执行过程里的工具行与子智能体行（`.blade-chat-tool-row`、`.blade-chat-agent-loop`） |
| `chatInputRoot` | 输入区外层（`.blade-chat-input`） |
| `chatInputInner` | 输入框、计划面板与队列面板共用的内容宽度 |
| `queuePanelRoot` | 会话队列面板（`.blade-chat-queue`）；改输入区左右内边距时在这里同步 `--blade-chat-queue-gutter` |
| `skillStatusBarRoot`、`skillStatusBarInner` | 富输入菜单里的技能状态条（第一方内置 Web 用） |

同一批锚点也是普通 CSS 的抓手：锚点只负责「可被选中」，视觉规则不在它身上，所以对你的锚点写 `.blade-chat-user-bubble { ... }` 不会被 SDK 的样式盖掉（SDK 的规则都在 `@layer components` / `@layer blade-chat-overrides`，Tailwind 工具类在 `@layer utilities`，你的样式不分层，按 CSS 层序本来就赢）。

### 锚点清单

每个可见区块的根元素都固定带一个 `blade-chat-*` 类，构成公开契约（`src/style.css` 顶部的登记块是唯一来源，构建会校验它和组件源码、三份 CSS 产物一致）：

| 区块 | 锚点 |
| --- | --- |
| 聊天根容器 | `.blade-chat` |
| 登录引导 / 连接状态条 / 出错条 / 回放条 | `.blade-chat-login`、`.blade-chat-banner`、`.blade-chat-error-bar`、`.blade-chat-replay-bar` |
| 消息区 | `.blade-chat-messages`、`.blade-chat-messages-scroll`、`.blade-chat-messages-content`、`.blade-chat-empty`、`.blade-chat-scroll-bottom`、`.blade-chat-scroll-bottom-label` |
| 用户消息 | `.blade-chat-user-row`、`.blade-chat-user-col`、`.blade-chat-user-bubble`、`.blade-chat-file-card` |
| 助手回复 | `.blade-chat-assistant-turn`、`.blade-chat-assistant-text`、`.blade-chat-thinking`、`.blade-chat-memory-refs`、`.blade-chat-render-error` |
| 工具调用 | `.blade-chat-tool-row`（执行过程里的工具行）、`.blade-chat-agent-loop`（子智能体行） |
| 提问卡 | `.blade-chat-ask-card`、`.blade-chat-ask-option` |
| 计划与队列 | `.blade-chat-plan`、`.blade-chat-plan-block`、`.blade-chat-queue`、`.blade-chat-queue-item`、`.blade-chat-queue-notice` |
| 跟进区 | `.blade-chat-followup`、`.blade-chat-followup-action` |
| 输入区 | `.blade-chat-input`、`.blade-chat-input-inner`、`.blade-chat-textarea`、`.blade-chat-input-toolbar` |
| 上下文卡片 | `.blade-chat-context-card`、`.blade-chat-context-summary`、`.blade-chat-context-icon`、`.blade-chat-context-copy`、`.blade-chat-context-title`、`.blade-chat-context-status`、`.blade-chat-context-chevron`、`.blade-chat-context-detail`、`.blade-chat-context-group-items` |
| Markdown 与代码块 | `.blade-chat-markdown`、`.blade-chat-prose`、`.blade-chat-table-wrapper`、`.blade-chat-codeblock`、`.blade-chat-codeblock-header`、`.blade-chat-codeblock-body` |
| 其他 | `.blade-chat-host`（`<blade-chat>` 内的挂载点）、`.blade-chat-advanced`、`.blade-chat-mcp-app`、`.blade-chat-error-row` |

### part 清单（`<blade-chat>` 的 Shadow DOM 专用）

Shadow DOM 把上面的类名挡在页面之外，所以**主要区块**额外带一个与锚点同名的 `part`（去掉 `blade-chat-` 前缀；根容器的锚点是 `blade-chat`，约定用 `root`），页面外层用 `::part()` 选：

```css
blade-chat::part(user-bubble) { background: #eef2ff; }
blade-chat::part(input-toolbar) { gap: 12px; }
```

清单（`src` 里每一处 `part` 都由构建校验，必须能对回锚点清单）：

| 分组 | part |
| --- | --- |
| 容器与状态 | `root`、`banner`、`error-bar`、`replay-bar`、`mcp-app` |
| 消息区 | `messages`、`messages-scroll`、`messages-content`、`empty`、`scroll-bottom` |
| 用户消息 | `user-row`、`user-bubble`、`file-card`、`error-row` |
| 助手回复 | `assistant-turn`、`assistant-text`、`thinking`、`memory-refs` |
| 工具与提问 | `tool-row`、`agent-loop`、`ask-card`、`ask-option` |
| 计划与队列 | `plan`、`plan-block`、`queue` |
| 跟进区 | `followup`、`followup-action` |
| 输入区 | `input`、`input-inner`、`textarea`、`input-toolbar` |

外围区块（`.blade-chat-context-*`、`.blade-chat-codeblock-*` 等）只有类名锚点，React 下可以直接选；`<blade-chat>` 下要改它们得用第 4 层的内嵌 `<style>`（那段样式就注入在 Shadow DOM 里）。

### CSS 变量清单

颜色是 `hsl()` 的三个分量（形如 `223 100% 54%`），几何是长度值。宿主盖掉这些变量即可整体换肤（React 下写在 `.blade-chat` 上——默认值就声明在这一层，写在祖先元素上会被盖掉；聊天区之外的 SDK 内容（Portal 到 body 的浮层、单独使用的组件）取 `:root` 上的值，宿主没声明时用零优先级的默认值；`<blade-chat>` 下写在元素上，变量能穿透 Shadow DOM，深浅主题下都生效）：

| 分组 | 变量 |
| --- | --- |
| 基础色 | `--background`、`--foreground`、`--card`、`--card-foreground`、`--popover`、`--popover-foreground` |
| 语义色 | `--primary`、`--primary-foreground`、`--muted`、`--muted-foreground`、`--accent`、`--accent-foreground`、`--destructive`、`--border`、`--ring` |
| 用户消息专用 | `--user-msg-bg`、`--user-msg-fg`、`--user-msg-border` |
| 布局（SDK 按容器宽度推导） | `--blade-chat-gutter`（消息区与输入区的左右留白）、`--blade-chat-turn-gap`（轮次间距）。两个变量声明在 `.blade-chat` 上，**设在祖先元素上不生效**（元素上的声明永远赢过继承值）。React 下直接对 `.blade-chat` 写规则，或用 `classNames.root` 传一个设该变量的工具类（如 `"[--blade-chat-gutter:2rem]"`）；`<blade-chat>` 下用第 4 层的内嵌 `<style>` |
| 布局（接入方按需覆盖） | `--blade-chat-queue-gutter`（队列面板左右留白，默认跟随 gutter）、`--blade-chat-pin-spacer`（消息顶置的底部补白，组件自己写）、`--blade-chat-input-top-border`（输入区上边框，组件自己写） |

深色主题的变量：`<blade-chat>` 挂在 `:host([theme="dark"])` 上（只声明在宿主元素这一层，所以元素上的覆盖在深色下同样生效）；React 下挂在带 `data-theme="dark"` 的 `.blade-chat` 或其祖先之内的 `.blade-chat` 上。

上面这些是**会改变 SDK 组件外观**的变量。另外随主题一起声明的还有 `--radius`、`--input`、`--destructive-foreground`：它们不在冻结的变量清单里。`--radius` 决定 Tailwind 圆角尺度（`rounded-md` 等由它推导）；`--input`、`--destructive-foreground` 供宿主在聊天容器里自绘 UI 时直接用。

### 区块级渲染器（renderers）

`classNames` 换不掉整个区块时用 `renderers`：每个渲染器拿到一个描述该区块的对象，返回 `ReactNode`；返回 `null` 走 SDK 默认渲染。

```tsx
<ChatView
  sessionId={id}
  renderers={{
    toolCall: (toolCall) => <MyToolCard toolCall={toolCall} />,
    userMessage: ({ message }) => <MyBubble message={message} />,
    assistantText: ({ message, streaming, compact }) => (compact ? null : <MyMarkdown text={message.content} />),
    askUserQuestion: ({ data, answered, onAnswer }) => <MyQuestions data={data} answered={answered} onAnswer={onAnswer} />,
    planUpdate: ({ plan, running }) => <MyPlanSteps plan={plan} running={running} />,
  }}
/>
```

- `toolCall`：`(toolCall: ToolCallInfo) => ReactNode | null`，见 `ToolCallRenderer`。
- `tool`：按工具名替换工具行展开后的详情，形如 `{ my_tool: MyToolDetail }`；组件拿到 `ToolRendererProps`（`toolCall`、`sessionId`），工具行本身（名称、状态、耗时）仍由 SDK 渲染。
- `userMessage`：`UserMessageRendererProps`——只替换用户消息气泡，消息行（`.blade-chat-user-row`）与图片/文件附件仍由 SDK 渲染；消息顶置依赖那个行容器，替换掉它新消息就不会被顶到视口顶部。
- `assistantText`：`AssistantTextRendererProps`——只替换助手正文，思考块、工具卡、附件照旧。
- `askUserQuestion`：`AskUserQuestionRendererProps`——`data` 是 `AskUserQuestionData`，`onAnswer` 与默认卡片同一个回调契约；照常作答才算完成这次提问。**提问工具优先走这个渲染器**，只有没配它时才回落到 `toolCall`（避免 `toolCall` 先拿到提问、而它没有作答回调）。
- `planUpdate`：`PlanUpdateRendererProps`——`plan` 是最近一次成功 `update_plan` 的解析结果；还没有解析出计划时渲染器不会被调用，回落到默认面板的「正在更新任务进度…」。

## 纯静态 HTML / Vue？

不需要本包——用后端托管的单文件产物 `<script src=".../sdk/blade-agent.js">` + `<blade-chat>` 自定义元素，行为与 `ChatView` 一致。Vue 项目用 `@blade-hq/agent-vue` 的 `<BladeChat>` 组件；区块定制用挂载式渲染器（`<blade-chat>` 元素的 `renderers` 属性），详见 agent-client README「`<blade-chat>` 的挂载式渲染器」。

## 独立工具详情

自行维护消息时间线的应用可按需使用公开入口 `@blade-hq/agent-react/tool-details`，无需依赖 `/internal` 或挂载完整聊天视图。入口导出 `getRenderer(name)`、`formatToolName`、`getToolDisplayLabel`、`parsePlanUpdate`、`ToolUiCardView`、`isToolUiCard`，以及 `ToolRendererProps`、`ToolUiCard` 类型。`getRenderer` 对内置工具返回共享组件，未注册的名称返回 `null`，宿主可组合自己的通用展示。工具组件接收公开的 `ToolCallInfo`，主题及 Tailwind 编译方式与聊天视图相同；涉及会话资源的工具卡片仍需 `BladeProvider` 与对应会话权限。

## 第一方内部入口

- `@blade-hq/agent-react/internal`：内置 Web 与浏览器插件用的聊天内部块、判定逻辑和连接器组件。
- `@blade-hq/agent-react/rich-input`：富输入（Tiptap 编辑器、提及、`/` 菜单、语音、模型选择）。
- `@blade-hq/agent-react/chat.css`：聊天正文的 Markdown 排版与动画，给自己编译 Tailwind 的第一方宿主（内置 Web、浏览器插件）引入；`style.full.css` 与 `blade-agent.js` 已经包含它。

三者都随包发布，但**不属于公开面**：不写进本文档与 `public-api.md`，版本之间可以随时改动或删除。

## 附录：公开声明

完整签名见 [public-api.md](./public-api.md)。本包公开声明：`BladeProvider`、`BladeProviderProps`、`BladeHost`、`HostAttachment`、`HostCatalogItem`、`useBladeClient`、`useAgentSession`、`UseAgentSessionOptions`、`UseAgentSessionResult`、`useReplay`、`UseReplayResult`、`ReplayMismatch`、`ReplayBar`、`ReplayBarProps`、`ReplayMismatchPrompt`、`ReplayMismatchPromptProps`、`ChatView`、`ChatViewProps`、`ChatViewClassNames`、`ChatViewRenderers`、`ChatViewSlots`、`UserMessageRendererProps`、`AssistantTextRendererProps`、`AskUserQuestionRendererProps`、`AskUserQuestionData`、`PlanUpdateRendererProps`、`PlanUpdateData`、`PlanStepStatus`、`ToolCallRenderer`、`ToolRendererProps`、`FollowupInteractionEvent`、`LlmChatHandle`、`LlmChatOptions`、`ChatCompletionTool`、`LlmToolCall`、`MarkdownContent`、`MarkdownContentProps`。

`@blade-hq/agent-client` 不再从本包转出，`BladeClient`、`AgentSession` 等直接从 `@blade-hq/agent-client` import。

## 主题资产 @

主题资产候选通过当前主题的资产列表获取，使用专用 `TopicAssetMention` 药丸；没有关联主题时不展示候选。首页与会话输入框复用候选查询、引用序列化和展示结构。

`useReferenceCandidates(getScope, { plugins, topics, files })` 在富输入子入口提供固定三组候选的并发查询、短等待与迟到刷新；作用域为 client、鉴权身份、session、topic，菜单使用 query 返回数组绑定 observe，退出时 cancel。宿主继续提供原有数据适配，控制器不执行工具或改写发送协议。

`queueTopicAssetReference(sessionId, { topic_id, path })`（`@blade-hq/agent-react/rich-input`）可在导航到当前用户的同主题会话前预填引用。发送只携带引用身份，元数据和权限由服务端重新判断；本轮续跑保留引用，下一条消息默认不继承。

会话文件树可通过宿主提供的提交动作显示“提交到资产”；只读或未关联主题时不显示写入口，服务端仍会独立检查权限。

文件提交共享组件：`TopicAssetSubmitDialog`（属性 `TopicAssetSubmitDialogProps`）提供目录选择和提交说明；`useTopicAssetSubmissionAccess` 查询当前会话的主题及写权限。二者用于宿主文件树接入，不能替代服务端鉴权。

### 选择插件条目

ChatView 和 `<blade-chat>` 的默认轻量输入支持 @ 搜索插件条目，候选显示中文插件名和图标。选中条目在输入框上方显示，可点 × 移除；发送后保留选择，刷新后恢复最近用户消息的选择。富输入使用同样的候选接口与 PluginRef 身份。自动读取失败时模型会收到明确失败说明。

### 应用资料展示

共享聊天视图展示消息级 `context_attachments`：气泡只显示正文，资料标签可展开查看纯文本详情，`data` 中的内部 JSON 与 ID 不显示。`ChatSendOptions.contextAttachments` 可沿共享发送入口传入 SDK；可靠后台发送先持久保存原业务输入与 requestId，再调用同一 `AgentSession.send`，按 `receipt.status` 判断接收结果。文件读取使用当前 `BladeProvider` 的 `BladeClient` 和资料指定的会话权限，失效或没有来源的文件显示「文件不可用」。内置 Web、扩展和嵌入视图使用相同实现。

### 独立嵌入提问卡片（React 19+）

自行管理消息时间线的宿主可从 `@blade-hq/agent-react/questions` 按需导入 `QuestionnaireQuestionBlock`（也导出为 `AskUserQuestionBlock`），无需加载整个 `ChatView`。该入口基于官方 shadcn Questionnaire，遵循 `@shadcn/react` 的 React 19+ 要求；原有 `ChatView` 入口及其问答渲染器保留 React 18 支持。

入口同时导出 `AskUserQuestionData` 和 `AskUserAnswerData` 类型。通过 `data`、`answered`、`answerData` 和 `sessionStatus` 提供问题及状态；`onAnswer(text, toolCallId, answerData)` 交给宿主，使用 `session.send(text, { askUserAnswer: { tool_call_id: toolCallId, ...answerData } })` 将原生结构化回答送回原始会话，不能送入普通文本队列。

Questionnaire 负责必答校验、原生单选/多选、自填和前后分页，不提供跳过问题的业务行为。宿主负责传输、提交失败反馈、刷新已保存的回答及主题样式；提交失败时以 `sessionStatus="failed"` 恢复当前选择供重试。问题类型及文本格式化函数与 BA 原生协议共用。

## 飞书授权接入

`ConnectorConnection` 通过 `type="device"` 或 `type="managed"` 选择连接方式，并接收对应连接组件的宿主回调。

`DeviceConnection` 接收宿主的 `read`、`act`、`onChanged` 回调及可选 `onDisable`、`diagnostics`。未传 `detail` 的授权界面可用 `initialPage="manage"` 在首次挂载时直达管理页；尚未关联应用时仍进入连接入口，不会自动创建应用或授权。初始权限采用飞书平台默认模板及官方 CLI 推荐清单，不以机器人/本人身份或 SW 已实现能力筛选。权限状态按企业侧开通、本人授权分别展示，未知不等于拒绝；工作能力目录另外说明当前能执行的操作。

首次关联应用后继续确认官方推荐的本人授权，允许两次扫码。企业审核要求以飞书页面为准；添加能力仍按当前操作核验和补充，核验失败保留连接与错误。统一授权流程按 `authorize` / `poll` 逐步展示当前飞书官方二维码，完成后显式 `finish`；PA 通过 `bindDelivery` 接入机器人消息，接入失败保留授权，可单独重试。完整分类选择在完成时替换启用集合，局部补权保留其他已选项；取消申请保留已有授权。增加能力时保留此助手原有停用状态，按钮显示“授权并保存”，暂停推送也不会被自动恢复。日志、历史步骤和原生错误编号放在连接帮助的高级排查内。

PA 等只需要授权界面的宿主可从 `@blade-hq/agent-react/connectors` 导入，避免加载整套聊天 UI。组件仅接收公开授权链接，二维码在本地生成。宿主须扫描组件源码（含 `FeishuCapabilitySelection.tsx`）的 Tailwind 样式，或使用 SDK 完整样式。认证身份变化时重建组件，避免沿用前一账号的视图。


### 聊天中的飞书连接

`@blade-hq/agent-react/connectors` 的 `DeviceConnection` 可传 `autoAuthorize`：仅在用户主动打开聊天授权卡片时开始准备官方二维码，设置页默认仍手动发起。`authorizationCapabilities` 用于只补当前操作需要的能力；已有有效二维码会继续使用，不重复生成。生成二维码不代表用户授权或企业审核已通过。 卡片宿主可用 `authorizationDescription` 提供按实际业务能力及身份生成的说明；`onAuthorizationDismiss` 让“暂时取消”只关闭当前窗口，保留其他渠道共用的授权链接。不传关闭回调时仍取消本次授权尝试。

首次连接默认只申请机器人能力；需要本人能力时按操作补充授权。已有连接的选择和授权不受影响。

### 连接器管理详情

`ConnectorConnection` 的 `detail` 传入名称、图标和 `rules` 内容，使用共享的紧凑头部、更多操作、权限/诊断二级页与确认框。只在 PA 等拥有对应能力的宿主传入 `bindDelivery`、`detail.preferences`、`detail.onOpenPush`；不提供的能力不会生成空标签。停用只改变本地启用意图，移除才会清除托管凭据并停止收推，两者分别确认。

普通 schema / 网页登录连接使用 `ConfigConnection`，宿主提供表单或登录内容、连接状态及已鉴权的动作回调。`ConnectorDetail` 可组合其他连接方式；动作可通过 `description` 提供菜单中的影响说明；动作类型为 `ConnectorDetailAction`，宿主插槽类型为 `ConnectorDetailOptions`，签名见 [公开 API](public-api.md)。切换连接器或认证身份时按身份重建组件，授权轮询只由连接组件持有。

源码集成时扫描新增的 `ConnectorDetail.tsx` / `ConfigConnection.tsx`、使用的 UI composites；Shadow DOM 宿主沿用 `OverlayRootProvider`。生产集成保留浏览器与 schema 表单的按需加载，不为使用详情而加载整套聊天 UI。

### ConnectorRulesPanel

从 `@blade-hq/agent-react/connectors` 导入 `ConnectorRulesPanel`，传入稳定的 `read` 和 `update` 回调（调用 `client.connectors.rules/updateRules`）。组件展示分组、分类、启用/关闭开关与恢复默认；保存成功才替换当前值，失败保留原设置。宿主通过 `className` 与继承主题接入已有样式；`onCountChange` 返回可设置规则组数。详情中的 `compact` 隐藏重复标题，并默认显示第一个业务分类；仍可选择全部及恢复所有分类的默认设置。

连接器宿主可通过 `ConnectorDetailOptions.name` 提供连接器名。飞书待开通权限提醒按连接器名、连接身份与权限集合摘要记忆展开状态；缺失权限归零时清理该连接器的旧记录；直接组合 `ConnectorDetail` 时可用 `noticeStorageKey` 指定本地记忆键。localStorage 不可用时保留内存内交互。



### 平台能力展示

`useCapabilities(client)` 消费共享 SDK 的能力快照，在有效期届满时刷新，失败不保留过期的 allow。返回 `null` 或 `status: "unknown"` 时表示暂时无法确认，known 且缺少对应 key 才表示未开通。内置 Web 的平台浏览器入口使用同一 hook；外部宿主可据此提供自己的入口，实际调用仍由资源服务鉴权。

`ComposerPlacement` arranges each built-in `ComposerControl`.
Pass `controlPlacement.extra` to add host-defined buttons to the composer.
Each `ComposerAction` supplies an `id`, `title`, optional `icon`, an
`onSelect` callback, and a `region` of `direct` or `more`. An optional
zero-based `index` positions the action among other controls in that region.

`ComposerPlacement.presentation` accepts optional `ComposerControlPresentation`
labels and icons for built-in composer controls, keyed by control ID.

聊天宿主可用 `planningPlaceholder` 设置规划模式的输入提示，默认提示保持原样。自定义 `ComposerProps` 和直接使用富输入的宿主可读取或传入 `planningPlaceholderText`。
