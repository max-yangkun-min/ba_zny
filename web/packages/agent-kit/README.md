# Blade Agent 前端 SDK

`@blade-hq/agent-kit` 是 Blade Agent 的前端 SDK。本期只在仓库内使用和验证，不包含 npm 发布说明。

## 子包

SDK 通过两个子包暴露能力：

- `@blade-hq/agent-kit/client`：纯网络客户端，提供 `BladeClient`、REST 资源方法和强类型 Socket.IO 连接。它不依赖 React，适合 Vue 项目、Node.js 服务端脚本和其他第三方集成。
- `@blade-hq/agent-kit/react`：React 绑定，提供 Provider、Hooks、Stores、组件和内部业务视图。Blade Agent 自带的 `apps/web` 使用这个子包完成全栈 dogfooding。

## 安装

仓库内应用通过 pnpm workspace 直接引用：

```bash
pnpm install
```

第三方项目可安装发布包，并按需要选择子包入口：

```bash
npm install @blade-hq/agent-kit @tanstack/react-query react react-dom sonner
```

```ts
import { BladeClient } from "@blade-hq/agent-kit/client"
import { BladeClientProvider } from "@blade-hq/agent-kit/react"
import "@blade-hq/agent-kit/style.css"
```

如果使用 `@blade-hq/agent-kit/chat`、`@blade-hq/agent-kit/session` 等预制 React UI，应用入口必须导入 `@blade-hq/agent-kit/style.css`。只使用 `/client` 或 hooks 自行渲染 UI 时不需要导入这份样式。

## ChatView 自定义渲染

`ChatView` 默认负责会话数据、Socket.IO 流式更新、历史加载、输入框、技能状态和滚动行为。第三方应用可以只改样式，也可以替换局部渲染。

```tsx
import { ChatView, type ToolRendererProps } from "@blade-hq/agent-kit/chat"

function BashTool({ toolCall }: ToolRendererProps) {
  return <pre>{toolCall.arguments}</pre>
}

<ChatView
  sessionId={sessionId}
  classNames={{
    root: "bg-white text-slate-950",
    messageListContent: "max-w-4xl",
    userMessage: "text-right",
    assistantText: "text-base leading-7",
    chatInputRoot: "border-t",
  }}
  components={{
    EmptyState: () => <div className="py-16 text-center">开始一个新任务</div>,
    SkillStatusBar: ({ sessionId }) => <div>当前会话：{sessionId}</div>,
  }}
  renderers={{
    tool: {
      Bash: BashTool,
    },
  }}
/>
```

如果需要完全自建聊天界面，可以直接使用 `useChat(sessionId)` 和 `skillsApi` / `useSkills()`。技能选择、`@skill` mention、会话技能状态等能力仍由现有 skills API 提供；`ChatView` 的 `components.SkillStatusBar` 可替换默认技能状态条，用来接入宿主自己的 Anthropic-style skills 入口或展示方式。

## 认证

SDK 支持网页授权、cookie 会话和显式 Bearer Token 三种模式。

### 浏览器零配置接入

浏览器中可以不填写后端地址和 PAT。SDK 默认使用当前页面的协议与 hostname，并连接 `8020` 端口。例如页面地址是 `https://demo.example.com:5173`，默认后端地址为 `https://demo.example.com:8020`。

React 应用可以直接初始化客户端并渲染完整连接面板：

```tsx
import {
  BladeClientProvider,
  BladeConnectionPanel,
  bootstrapBladeClient,
} from "@blade-hq/agent-kit/react"

const client = bootstrapBladeClient()

root.render(
  <BladeClientProvider client={client}>
    <BladeConnectionPanel />
    <App />
  </BladeClientProvider>,
)
```

如果业务页面只需要紧凑入口，可以使用：

```tsx
import { BladeConnectionButton } from "@blade-hq/agent-kit/connection"

<BladeConnectionButton />
```

用户点击后会打开 Blade Agent 登录和授权窗口。授权完成后，一次性授权码会被兑换成 PAT；PAT 不会出现在 URL 或跨窗口消息中。

非 React 应用可以使用同一套底层 API 自建界面：

```ts
import { BladeClient } from "@blade-hq/agent-kit/client"

const client = new BladeClient()
await client.auth.restore()

loginButton.addEventListener("click", async () => {
  const user = await client.auth.connectWithPopup()
  console.log(`已连接：${user.display_name ?? user.username}`)
})
```

`connectWithPopup()` 必须直接在点击等用户手势中调用，否则浏览器可能拦截授权窗口。`client.auth.getConnectionSnapshot()` 和 `subscribe()` 可用于 Vue、Svelte 等框架的状态绑定。

### 手动配置后端地址

完整地址配置优先于自动推导：

```ts
const client = new BladeClient({ baseUrl: "https://blade.example.com" })
```

如果只需覆盖默认端口，可以使用：

```ts
const client = new BladeClient({ port: 9000 })
```

`baseUrl` 和 `port` 不能同时传入。切换运行中的客户端可调用 `client.setBaseUrl(nextUrl)`；SDK 会断开旧 Socket，并按新后端隔离恢复登录状态。

Node.js、SSR 和其他没有 `window.location` 的环境无法自动推导地址，必须显式传入 `baseUrl`。popup 登录也只在浏览器中可用，服务端程序应使用显式 PAT。

### 登录状态存储

网页授权默认把认证信息保存到业务页面的 `localStorage`，并按后端 Base URL 隔离。断开连接只会清理当前页面针对当前后端保存的认证信息，不会撤销账户级 PAT。

如果宿主页面安全要求更高，可以仅保存在内存中：

```ts
const client = new BladeClient({ authStorage: false })
```

也可以传入实现 `get`、`set`、`remove` 的自定义 `BladeAuthStorage`。宿主页面若发生 XSS，页面脚本可能读取 localStorage 中的 PAT；接入方应根据自身安全边界选择存储方式。

### Cookie 会话

首方 Web 应用通常使用 cookie 会话：

```ts
const client = new BladeClient({ baseUrl: "https://blade.example.com" })
```

这种模式下，REST 请求始终使用 `credentials: "include"`，不会发送 `Authorization`；Socket.IO 连接不发送 token，由浏览器自动携带 cookie。

### 显式 PAT

自动授权不适用时，可以在构造 `BladeClient` 时注入 PAT。Token 不能在单次方法调用时临时传入：

```ts
const client = new BladeClient({
  baseUrl: "https://blade.example.com",
  token: "sk-blade-xxx",
})
```

这种模式下，REST 请求仍然携带 cookie，同时额外发送 `Authorization: Bearer sk-blade-xxx`；Socket.IO 连接会发送 `auth: { token: "sk-blade-xxx" }`。当 cookie 和 Bearer Token 同时存在时，由后端按现有规则优先识别 Bearer Token，SDK 不主动二选一。

如果 `token` 是空字符串，SDK 按 cookie 会话模式处理，不会发送空的 `Authorization` 或 Socket.IO token。`buildAuthedUrl()` 只会给同一后端域名追加 `?token=...`，用于文件预览等无法自定义请求头的场景；外部绝对 URL 不会被追加 Blade token。

显式传入的 Token 始终由调用方管理。SDK 不会持久化、覆盖或删除它，也不会对它执行 popup 授权流程。

### 常见连接问题

- **服务未启动或地址错误**：确认 Blade Agent 已监听目标 hostname 和端口，再在连接面板中修改地址并重新检测。
- **HTTPS 页面连接 HTTP 后端**：浏览器会阻止混合内容。请为 Blade Agent 提供 HTTPS，或通过同一 HTTPS 入口反向代理。
- **授权窗口没有打开**：允许当前业务页面弹出窗口，然后重新点击“连接 Blade Agent”。
- **登录已失效**：SDK 会清理失效的受管 Token，重新点击连接即可。
- **页面刷新后需要再次连接**：浏览器可能禁用了 localStorage，或接入方配置了 `authStorage: false`。

## 类型生成

SDK 的类型来源以后端为准，生成产物提交到仓库，确保本地安装后可以直接 typecheck。

- REST 类型来自 FastAPI 暴露的 `/openapi.json`，由 `openapi-typescript` 生成到 `src/client/types/rest.ts`。
- Socket.IO 事件类型来自后端 `socket_schemas` 中的 Pydantic schema，生成到 `src/client/types/socket-events.ts`。
- `src/client/types/index.ts` 提供业务侧常用类型别名，避免应用代码直接依赖冗长的 OpenAPI 路径类型。

本地更新类型时，需要先启动后端，再执行：

```bash
cd web
pnpm -F @blade-hq/agent-kit gen:types
```

CI 会重新生成类型并校验 `web/packages/agent-kit/src/client/types/` 没有 diff，用来阻止后端 schema 与前端 SDK 类型漂移。
