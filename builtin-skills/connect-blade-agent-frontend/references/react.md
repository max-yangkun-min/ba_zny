# React

```bash
npm install @blade-hq/agent-client @blade-hq/agent-react
```

在独立模块创建唯一客户端；其他文件只导入它，禁止再次 `new BladeClient`：

```ts
// src/blade.ts
import { BladeClient } from "@blade-hq/agent-client"
export const client = new BladeClient({
  baseUrl: import.meta.env.VITE_BA_URL ?? "http://127.0.0.1:8020",
})
```

在 `main.tsx` 使用同一客户端：

```tsx
import { BladeProvider } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.css"
import { client } from "./blade"

root.render(<BladeProvider client={client}><App /></BladeProvider>)
```

通过页面的登录/连接入口按 `operations.md` 创建声明式会话；沙盒验证时由智能体自动点击该入口并完成新标签页授权。模型目录固定是 `{ default, models }`，不要把它当数组，也不要编造 `ModelCatalogItem`：

```tsx
import type { AgentSession, ModelOption } from "@blade-hq/agent-client"
import { ChatView } from "@blade-hq/agent-react"
import { client } from "./blade"

const [sessionId, setSessionId] = useState<string>()
const [session, setSession] = useState<AgentSession | null>(null)
const [models, setModels] = useState<ModelOption[]>([])
const [selectedModel, setSelectedModel] = useState("")
const [jobTarget, setJobTarget] = useState("")

async function start(model?: string) {
  if (!client.hasToken()) await client.auth.login()
  const catalog = await client.models.list()
  const selected = model ?? catalog.default
  setModels(catalog.models)
  setSelectedModel(selected)
  const created = await createResumeSession(selected)
  setSession(null)
  setSessionId(created.sessionId)
}

async function addContext() {
  const visible = session
  const role = jobTarget.trim()
  if (!visible || !role) return
  await visible.attach("求职目标", { role })
}

{sessionId ? (
  <ChatView key={sessionId} sessionId={sessionId} onSessionReady={setSession} />
) : (
  <button onClick={() => void start()} disabled={loading}>开始</button>
)}
<input value={jobTarget} onChange={(event) => setJobTarget(event.target.value)} />
<button onClick={addContext} disabled={!session || !jobTarget.trim()}>添加求职目标</button>
```

模型选择器遍历 `models`，显示 `model.label`、提交 `model.id`，切换时调用 `start(model.id)` 创建新会话。`BladeClient`、`AgentSession`、`ModelOption` 只从 `@blade-hq/agent-client` 导入；`BladeProvider`、`ChatView` 只从 `@blade-hq/agent-react` 导入。不要传 `createOptions`，否则会创建第二个会话。`onSessionReady` 只能保存 `session`；禁止在其中自动添加 Context。Context 必须来自输入框并由用户点击添加。

轮询时先固定已判空的会话，避免 TypeScript 报 nullable：

```tsx
useEffect(() => {
  const visible = session
  if (!visible) return
  const refresh = async () => {
    setFileCount(await visible.countFiles())
  }
  void refresh()
  const timer = setInterval(() => void refresh(), 3000)
  return () => clearInterval(timer)
}, [session])
```
