# Vue

安装 `@blade-hq/agent-client@<version>` 获得官方类型，版本按 SKILL.md「安装」一节取到的 Server 版本钉死；断网时改装 BA `manifest.json` 中的 client tgz。在独立模块创建唯一客户端并加载 BA 内置 Web Component：
新建项目的工具版本使用 Vue `^3.5`、TypeScript `^5.7`、Vite `^6`、`@vitejs/plugin-vue` `^5.2`、`vue-tsc` `^2.2`，避免旧版 `vue-tsc` 与新版 TypeScript 冲突。

```ts
// src/blade.ts
import { BladeClient, type AgentSession } from "@blade-hq/agent-client"
// 必须替换成 public.agent 或当前请求 origin；两者都没有时写成空字符串。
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

let loading: Promise<void> | undefined
export function loadBladeChat() {
  if (!baUrl) return Promise.reject(new Error("请先配置 Blade Agent 服务地址"))
  if (customElements.get("blade-chat")) return Promise.resolve()
  return loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = `${baUrl}/sdk/blade-agent.js`
    script.onload = () => resolve()
    script.onerror = () => {
      script.remove()
      loading = undefined
      reject(new Error("聊天组件加载失败"))
    }
    document.head.append(script)
  })
}

export function getBladeChat(element: Element | null) {
  const api = (window as unknown as Window & {
    BladeAgent: { getChat(target: Element | null): Promise<AgentSession> }
  }).BladeAgent
  return api.getChat(element)
}
```

组件从该模块导入 `client` 和 `getBladeChat`，并从包中导入 `type AgentSession`。通过页面的登录/连接入口按 `operations.md` 创建会话；沙盒验证时由智能体自动点击该入口并完成新标签页授权。模型目录固定读取 `catalog.models`，显示 `model.label`，默认值是 `catalog.default`。`src/vite-env.d.ts` 只写 `/// <reference types="vite/client" />`；不要另写全局 `Window`、`BladeAgent` 或 `*.vue` 类型。

```ts
import type { AgentSession, ModelOption } from "@blade-hq/agent-client"
import { baUrl, baUrlLoadError, client, getBladeChat, loadBladeChat, resetBaUrl, saveBaUrl } from "./blade"

const sessionId = ref("")
const activeSession = ref<AgentSession | null>(null)
const models = ref<ModelOption[]>([])
const baUrlDraft = ref(baUrl)
const baUrlError = ref(baUrlLoadError)

function applyBaUrl() {
  try {
    saveBaUrl(baUrlDraft.value)
  } catch (error) {
    baUrlError.value = error instanceof Error ? error.message : "服务地址无效"
  }
}

function applyResetBaUrl() {
  try {
    resetBaUrl()
  } catch (error) {
    baUrlError.value = error instanceof Error ? error.message : "无法清除已保存的服务地址"
  }
}

async function start() {
  if (!client) throw new Error("请先配置 Blade Agent 服务地址")
  if (!client.hasToken()) await client.auth.login()
  await loadBladeChat()
  const catalog = await client.models.list()
  models.value = catalog.models
  selectedModel.value = catalog.default
  const next = await createResumeSession(selectedModel.value) // operations.md 中的函数
  const id = next.sessionId
  next.dispose()
  sessionId.value = id
}

async function switchModel(model: string) {
  const next = await createResumeSession(model)
  const id = next.sessionId
  next.dispose()
  activeSession.value = null
  sessionId.value = id
  // 不要 querySelector/getChat；等待新 blade-chat 的 ready 事件。
}

async function ready(event: Event) {
  activeSession.value = await getBladeChat(event.currentTarget as Element)
}

const jobTarget = ref("")
async function addContext() {
  const visible = activeSession.value
  if (!visible || !jobTarget.value.trim()) return
  await visible.attach("求职目标", { role: jobTarget.value.trim() })
}
```

```vue
<label>Blade Agent 服务地址
  <input v-model="baUrlDraft" />
</label>
<button @click="applyBaUrl">保存</button>
<button @click="applyResetBaUrl">恢复默认</button>
<p v-if="baUrlError" role="alert">{{ baUrlError }}</p>
<button v-if="!sessionId" @click="start" :disabled="!client || loading">开始</button>
<template v-else>
  <select v-model="selectedModel" @change="switchModel(selectedModel)" :disabled="loading">
    <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label }}</option>
  </select>
  <blade-chat :key="sessionId" :base-url="baUrl" :session-id="sessionId"
    @blade-session-ready="ready" style="display:block;height:640px" />
</template>
```

地址设置始终可见；localStorage key 中的 `resume-assistant` 要替换成应用自己的稳定 ID。`client` 为空时不加载 SDK、不调用 SDK，仍渲染地址编辑器。保存或恢复后刷新页面重建单例客户端。Context 必须加到 `ready` 得到的可见会话实例。把 `blade-chat` 配置为 Vue 自定义元素。不要提前渲染无 ID 的聊天组件，也不要自己手写 BladeClient/Model/Session 类型。
`ready` 只保存会话，禁止在其中自动添加硬编码 Context；页面输入框和按钮调用 `addContext()`。所有加载状态在 `finally` 中恢复。

```ts
// vite.config.ts
export default defineConfig({
  plugins: [vue({ template: { compilerOptions: {
    isCustomElement: (tag) => tag === "blade-chat",
  } } })],
})
```

文件轮询固定写法如下，不要只在 ready 时检查一次：

```ts
let timer: ReturnType<typeof setInterval> | undefined
watch(activeSession, (value) => {
  clearInterval(timer)
  if (!value) return
  const visible = value
  const refresh = async () => {
    fileCount.value = await visible.countFiles()
    const output = await visible.listDir("输出").catch(() => [])
    resumeReady.value = output.some((x) => !x.is_dir && x.path === "输出/简历.md")
  }
  void refresh()
  timer = setInterval(() => void refresh(), 3000)
}, { immediate: true })
onBeforeUnmount(() => clearInterval(timer))
```

这段 `watch` 放在 `<script setup>` 顶层，只注册一次；不要放进 `ready()`。
