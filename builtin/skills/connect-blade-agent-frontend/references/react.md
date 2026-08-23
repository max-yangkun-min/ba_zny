# React

先按 SKILL.md「安装」一节取到 Server 版本，两个包都钉死这个版本：

```bash
npm install @blade-hq/agent-client@<version> @blade-hq/agent-react@<version>
```

在独立模块创建唯一客户端；其他文件只导入它，禁止再次 `new BladeClient`。`DEFAULT_BA_URL`
必须在开发时替换成整体提示词 `<platform-services>` 中的公开 `agent`，缺失时用当前请求 origin；
不要保留示例值，两者都没有时写成空字符串：

```ts
// src/blade.ts
import { BladeClient } from "@blade-hq/agent-client"
export const DEFAULT_BA_URL = "<真实浏览器可访问的 Blade Agent origin>"
const BA_URL_STORAGE_KEY = "blade-app:resume-assistant:ba-url"

function normalizeBaUrl(raw: string) {
  const url = new URL(raw.trim())
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("服务地址只支持 HTTP 或 HTTPS")
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error("请填写 Blade Agent Server 根地址")
  }
  if (url.hostname === "host.docker.internal") {
    throw new Error("host.docker.internal 只有沙盒内部可访问，请填写浏览器可访问的地址")
  }
  return url.origin
}

function loadBaUrl() {
  let fallback = ""
  try {
    fallback = DEFAULT_BA_URL ? normalizeBaUrl(DEFAULT_BA_URL) : ""
  } catch {
    // 注入值缺失或无效时保持可渲染，由用户在 UI 中填写。
  }
  let saved: string | null = null
  let storageError = ""
  try {
    saved = localStorage.getItem(BA_URL_STORAGE_KEY)
  } catch {
    storageError = fallback
      ? "浏览器存储不可用，当前使用默认地址"
      : "浏览器存储不可用，请填写服务地址"
  }
  if (!saved) return fallback
    ? { value: fallback, error: storageError }
    : { value: "", error: storageError || "Blade Agent 服务地址未配置" }
  try {
    return { value: normalizeBaUrl(saved), error: "" }
  } catch {
    return {
      value: fallback,
      error: fallback
        ? "已忽略无效的已保存地址，请重新保存或恢复默认"
        : "已保存的地址无效，请重新填写或恢复默认",
    }
  }
}
const loadedBaUrl = loadBaUrl()
export const baUrl = loadedBaUrl.value
let clientError = loadedBaUrl.error
export let client: BladeClient | null = null
if (baUrl) {
  try {
    client = new BladeClient({ baseUrl: baUrl })
  } catch (error) {
    clientError = error instanceof Error ? error.message : "Blade Agent 服务地址不可用"
  }
}
export const baUrlLoadError = clientError
export function saveBaUrl(value: string) {
  localStorage.setItem(BA_URL_STORAGE_KEY, normalizeBaUrl(value))
  location.reload()
}
export function resetBaUrl() {
  localStorage.removeItem(BA_URL_STORAGE_KEY)
  location.reload()
}
```

在 `main.tsx` 使用同一客户端：

```tsx
import { BladeProvider } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.full.css"
import { client } from "./blade"

root.render(client
  ? <BladeProvider client={client}><App /></BladeProvider>
  : <App />
)
```

## 样式：默认用 style.full.css

聊天组件同时带 Tailwind class 和 `blade-chat-*` 类，两份样式覆盖范围不同：

- **`style.full.css`**：布局兜底 + 编译好的 Tailwind 产物，自包含。**项目没装 Tailwind 就用它。**
- **`style.css`**：只有布局兜底。项目自己装了 Tailwind、且 `content` 配了扫描
  `node_modules/@blade-hq/agent-react` 时才用它，可以少一份重复 CSS。

选错的后果不会报错：只引 `style.css` 而项目没有 Tailwind 时，工具调用块、思考折叠块
的内部结构会退化成没有布局的裸 HTML，看着像"样式丢了"。拿不准就用 `style.full.css`。

两份都不会动应用自己的样式：里面的重置规则都限定在聊天组件内部，不含全局 reset。

配色默认浅色。应用本身是深色的，给 `ChatView` 传 `theme="dark"`；写法和其余配色约定见
[默认界面布局](layout.md) 的「配色」一节。

通过页面的登录/连接入口按 `operations.md` 创建声明式会话；沙盒验证时由智能体自动点击该入口并完成新标签页授权。模型目录固定是 `{ default, models }`，不要把它当数组，也不要编造 `ModelCatalogItem`：

```tsx
import type { AgentSession, ModelOption } from "@blade-hq/agent-client"
import { ChatView } from "@blade-hq/agent-react"
import { baUrl, baUrlLoadError, client, resetBaUrl, saveBaUrl } from "./blade"

const [sessionId, setSessionId] = useState<string>()
const [session, setSession] = useState<AgentSession | null>(null)
const [models, setModels] = useState<ModelOption[]>([])
const [selectedModel, setSelectedModel] = useState("")
const [jobTarget, setJobTarget] = useState("")
const [baUrlDraft, setBaUrlDraft] = useState(baUrl)
const [baUrlError, setBaUrlError] = useState(baUrlLoadError)

function applyBaUrl() {
  try {
    saveBaUrl(baUrlDraft)
  } catch (error) {
    setBaUrlError(error instanceof Error ? error.message : "服务地址无效")
  }
}

function applyResetBaUrl() {
  try {
    resetBaUrl()
  } catch (error) {
    setBaUrlError(error instanceof Error ? error.message : "无法清除已保存的服务地址")
  }
}

async function start(model?: string) {
  if (!client) throw new Error("请先配置 Blade Agent 服务地址")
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

<label>Blade Agent 服务地址
  <input value={baUrlDraft} onChange={(event) => setBaUrlDraft(event.target.value)} />
</label>
<button onClick={applyBaUrl}>保存</button>
<button onClick={applyResetBaUrl}>恢复默认</button>
{baUrlError && <p role="alert">{baUrlError}</p>}
{sessionId ? (
  <ChatView key={sessionId} sessionId={sessionId} onSessionReady={setSession} />
) : (
  <button onClick={() => void start()} disabled={!client || loading}>开始</button>
)}
<input value={jobTarget} onChange={(event) => setJobTarget(event.target.value)} />
<button onClick={addContext} disabled={!session || !jobTarget.trim()}>添加求职目标</button>
```

地址设置始终可见；localStorage key 中的 `resume-assistant` 要替换成应用自己的稳定 ID。`client` 为空时不要渲染 `BladeProvider` 或调用 SDK，仍渲染包含地址编辑器的 `App`。保存或恢复后通过刷新页面按新地址重建单例客户端；不要在事件里再次 `new BladeClient`。模型选择器遍历 `models`，显示 `model.label`、提交 `model.id`，切换时调用 `start(model.id)` 创建新会话。`BladeClient`、`AgentSession`、`ModelOption` 只从 `@blade-hq/agent-client` 导入；`BladeProvider`、`ChatView` 只从 `@blade-hq/agent-react` 导入。不要传 `createOptions`，否则会创建第二个会话。`onSessionReady` 可以保存 `session`，并按 operations.md 在这个可见实例上调用 `attachApp`；禁止在其中自动调用 `attach()` 添加临时 Context。临时 Context 必须来自输入框并由用户点击添加。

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
