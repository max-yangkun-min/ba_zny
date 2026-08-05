# Vue

安装 `@blade-hq/agent-client` 获得官方类型；断网时改装 BA `manifest.json` 中的 client tgz。在独立模块创建唯一客户端并加载 BA 内置 Web Component：
新建项目的工具版本使用 Vue `^3.5`、TypeScript `^5.7`、Vite `^6`、`@vitejs/plugin-vue` `^5.2`、`vue-tsc` `^2.2`，避免旧版 `vue-tsc` 与新版 TypeScript 冲突。

```ts
// src/blade.ts
import { BladeClient, type AgentSession } from "@blade-hq/agent-client"
export const baUrl = import.meta.env.VITE_BA_URL ?? "http://127.0.0.1:8020"
export const client = new BladeClient({ baseUrl: baUrl })

let loading: Promise<void> | undefined
export function loadBladeChat() {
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
import { client, baUrl, getBladeChat, loadBladeChat } from "./blade"

const sessionId = ref("")
const activeSession = ref<AgentSession | null>(null)
const models = ref<ModelOption[]>([])

async function start() {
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
<button v-if="!sessionId" @click="start">开始</button>
<template v-else>
  <select v-model="selectedModel" @change="switchModel(selectedModel)" :disabled="loading">
    <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label }}</option>
  </select>
  <blade-chat :key="sessionId" :base-url="baUrl" :session-id="sessionId"
    @blade-session-ready="ready" style="display:block;height:640px" />
</template>
```

Context 必须加到 `ready` 得到的可见会话实例。把 `blade-chat` 配置为 Vue 自定义元素。不要提前渲染无 ID 的聊天组件，也不要自己手写 BladeClient/Model/Session 类型。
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
