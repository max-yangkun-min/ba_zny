# @blade-hq/agent-react

Blade Agent 的 React 绑定：`BladeProvider` + `useAgentSession` + 开箱即用的 `ChatView` 聊天界面。支持 React 18 与 19（CI 两个版本 matrix 验证）。

```bash
pnpm add @blade-hq/agent-client @blade-hq/agent-react
```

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
})

state?.messages     // ChatMessage[]，直接渲染
state?.isStreaming  // 是否正在流式回复
await session?.send("你好")
```

`send()` 在服务端接受消息后返回 `true`；整理中或其他冲突被拒绝时返回 `false`，内置 `ChatView` 会保留输入内容。

返回值见 `UseAgentSessionResult`。语义要点：

- 优先级：`sessionId`（连接既有会话）> `createOptions`（按配置新建）> 默认新建。
- 自动创建只发生一次（含 React StrictMode 双跑）；创建出的 id 通过 `onSessionCreated` 交还，重挂载时把它作为 `sessionId` 传回即可复用会话。
- 同一 `sessionId` 的多次调用复用同一 `AgentSession` 实例（引用计数）；卸载后延迟释放，路由抖动不会断连。

## ChatView

完整聊天界面：消息列表（Markdown、代码高亮、工具调用、提问卡片）+ 输入框 + 连接状态条 + 登录引导。

```tsx
<ChatView
  sessionId={id}                       // 可选；不传自动建会话
  createOptions={{ intent: "..." }}    // 自动建会话时的配置
  onSessionCreated={(id) => ...}       // 自动创建的会话 id 交还调用方
  onSessionReady={(session) => ...}    // 会话实例就绪（页面协作高级用法）
  commands={{ "map.highlight": (data) => map.highlight(data) }}  // 智能体 → 页面指令
  placeholder="输入消息..."
  classNames={{ root: "...", banner: "...", messages: "...", input: "..." }}  // ChatViewClassNames
  renderers={{ toolCall: (info) => <MyToolCard info={info} /> }}              // ChatViewRenderers
  slots={{ header: <MyHeader />, emptyState: <MyEmpty />, footer: <MyTip /> }} // ChatViewSlots
/>
```

全部 props 见 `ChatViewProps`。样式说明：

- 必须引入一份样式，按宿主有没有 Tailwind 二选一：
  - **`style.full.css`**（默认选它）：布局兜底 + 编译好的 Tailwind 产物，自包含，宿主没装 Tailwind 也是完整视觉。
  - **`style.css`**：只有 `.blade-chat-*` 布局兜底。宿主自己装了 Tailwind、且 `content` 配了扫描 `node_modules/@blade-hq/agent-react` 时用它，可以少一份重复 CSS。选错不会报错，只是工具块、思考块内部会退化成没有布局的裸 HTML。
  - 两份都不含 Tailwind preflight 这类全局 reset，引入后不会影响宿主页面自己的排版；组件需要的那点重置限定在 `.blade-chat` 子树内（见 `src/scoped-preflight.css`）。Shadow DOM 版（`<blade-chat>`）不受此限，它注入的是带 preflight 的完整产物。
- 颜色走 CSS 变量，可整体换肤；深色页面要在根元素上写 `data-theme="dark"`，否则拿到的是默认的浅色变量。
- `renderers.toolCall` 返回 `null` 时回落到默认工具卡片。
- **内边距按容器宽度伸缩**，嵌进窄侧栏（300–400px）时会自动收窄，不看浏览器视口。代价是聊天容器需要有确定宽度——放在 flex/grid 里被拉伸，或显式给宽度都可以；放进 `width: fit-content`、`inline-flex` 这类由内容决定宽度的父容器会塌缩。

## MarkdownContent

单独渲染一段智能体消息 Markdown（含代码复制按钮、XSS 消毒；HTML 经 sanitize 白名单处理，不接受任意 raw HTML）：

```tsx
<MarkdownContent content={markdownText} />
```

传了 `sessionId` 才会把智能体产出文件的 `MEDIA:` 行折叠成下载卡片（下载要用它）。`ChatView` 内部已经传好，只有单独用 `MarkdownContent` 时需要自己给：

```tsx
<MarkdownContent sessionId={sessionId}>{markdownText}</MarkdownContent>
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

2. **CSS 变量换肤**（React 与 `<blade-chat>` 通用）：所有颜色走 `--primary`、`--background`、`--muted` 等变量（完整清单见 style.css 开头）。页面直接覆盖即可穿透 Shadow DOM：

```css
blade-chat { --primary: 262 83% 58%; height: 640px; }
```

3. **classNames props**（React）：`ChatView` 的 `classNames` 把自定义 class（含你自己构建的 Tailwind 工具类）挂到根节点、消息区、输入区等关键节点上，见 `ChatViewClassNames`。

4. **内嵌 `<style>`（纯 HTML / Vue）**：`<blade-chat>` 的直接 `<style>` 子元素会被注入 Shadow DOM、排在内置样式之后，可用 `.blade-chat-*` 类名做任意深度定制：

```html
<blade-chat base-url="...">
  <style>
    .blade-chat-user-bubble { background: #eef2ff; }
    .blade-chat-thinking { font-size: 15px; }
  </style>
</blade-chat>
```

## 纯静态 HTML / Vue？

不需要本包——用后端托管的单文件产物 `<script src=".../sdk/blade-agent.js">` + `<blade-chat>` 自定义元素，行为与 `ChatView` 一致；详见 agent-client README 与接入文档。

## 附录：re-export 自 @blade-hq/agent-client

为方便单包引入，本包 re-export 了 agent-client 的全部公开声明（`BladeClient`、`AgentSession`、`SessionState`、协议类型等），文档一律见 [agent-client 的 README](../agent-client/README.md)。完整签名见 [public-api.md](./public-api.md)。

本包自有声明：`BladeProvider`、`BladeProviderProps`、`useBladeClient`、`useAgentSession`、`UseAgentSessionOptions`、`UseAgentSessionResult`、`ChatView`、`ChatViewProps`、`ChatViewClassNames`、`ChatViewRenderers`、`ChatViewSlots`、`ToolCallRenderer`、`MarkdownContent`、`MarkdownContentProps`。
