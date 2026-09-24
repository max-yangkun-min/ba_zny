<script setup lang="ts">
import type { AgentSession, ModelOption, ToolCallInfo } from "@blade-hq/agent-client"
import { BladeChat, defineMountRenderer, useAgentSession } from "@blade-hq/agent-vue"
import { computed, onBeforeUnmount, ref, shallowRef } from "vue"
import { baUrl, client } from "./blade"
import ResumeFileCard from "./ResumeFileCard.vue"
import { skillFiles, solutionFiles } from "./resume-assets"

const session = shallowRef<AgentSession | null>(null)
// 会话状态快照：驱动顶部状态提示
const sessionState = useAgentSession(session)
const replying = computed(() => sessionState.value?.isStreaming ?? false)
// 写简历文件的工具卡换成自己的 Vue 组件，其余工具卡照旧
const renderers = {
  toolCall: defineMountRenderer<{ toolCall: ToolCallInfo }>(ResumeFileCard, {
    match: ({ toolCall }) => toolCall.name === "Write",
  }),
}
const sessionId = ref("")
const selectedModel = ref("")
const models = ref<ModelOption[]>([])
const jobTarget = ref("")
const fileCount = ref(0)
const resumeReady = ref(false)
const status = ref("正在准备简历制作助手…")
const errorMessage = ref("")
const preparing = ref(false)
let fileTimer: ReturnType<typeof setInterval> | undefined

async function ensureLogin() {
  if (!client.hasToken()) await client.auth.login()
}

async function loadModels() {
  const catalog = await client.models.list()
  models.value = catalog.models
  selectedModel.value ||= catalog.default
}

async function startResumeAssistant() {
  if (preparing.value) return
  preparing.value = true
  errorMessage.value = ""
  status.value = "正在登录并装载简历助手…"
  try {
    await ensureLogin()
    await loadModels()
    status.value = "正在创建简历制作会话…"
    const next = await client.sessions.create({
      solution: { files: solutionFiles, role: "resume-writer" },
      skills: [
        {
          name: "example/resume-export",
          files: skillFiles,
        },
      ],
      config: { model: selectedModel.value || undefined },
    })
    const nextSessionId = next.sessionId
    next.dispose()
    clearInterval(fileTimer)
    session.value = null
    fileCount.value = 0
    resumeReady.value = false
    sessionId.value = nextSessionId
    status.value = "正在连接简历制作助手…"
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error)
    status.value = "简历助手准备失败"
  } finally {
    preparing.value = false
  }
}

async function switchModel() {
  if (!sessionId.value) return
  await startResumeAssistant()
}

async function onSessionReady(ready: AgentSession) {
  session.value = ready
  status.value = "简历制作助手已就绪"
  await refreshFiles()
  clearInterval(fileTimer)
  fileTimer = setInterval(() => void refreshFiles(), 2500)
}

async function countFiles(path = ""): Promise<number> {
  return session.value?.countFiles(path) ?? 0
}

async function refreshFiles() {
  if (!session.value || !sessionId.value) return
  try {
    fileCount.value = await countFiles()
    const output = await session.value?.listDir("输出").catch(() => []) ?? []
    resumeReady.value = output.some((entry) => !entry.is_dir && entry.path === "输出/简历.md")
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error)
  }
}

async function addJobContext() {
  const target = jobTarget.value.trim()
  if (!session.value || !target) return
  await session.value.attach("求职目标", { role: target })
  jobTarget.value = ""
}

async function downloadResume() {
  if (!session.value) {
    errorMessage.value = "简历会话尚未就绪"
    return
  }
  errorMessage.value = ""
  status.value = "正在下载简历…"
  try {
    await session.value.downloadFile("输出/简历.md", "简历.md")
    status.value = "简历已开始下载"
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error)
    status.value = "简历下载失败，请重试"
  }
}

onBeforeUnmount(() => {
  clearInterval(fileTimer)
})
</script>

<template>
  <main class="page">
    <header>
      <div>
        <p class="eyebrow">Blade Agent · Vue 示例</p>
        <h1>简历制作助手</h1>
        <p class="subtitle">梳理真实经历，面向目标岗位生成清晰可信的中文简历。</p>
      </div>
      <div class="status" :class="{ error: errorMessage }">
        {{ errorMessage || (replying ? "助手正在回复…" : status) }}
      </div>
    </header>

    <section class="toolbar">
      <button v-if="!sessionId" class="primary" :disabled="preparing" @click="startResumeAssistant">
        {{ preparing ? "正在准备…" : "登录并开始制作简历" }}
      </button>
      <template v-else>
        <label>
          使用模型
          <select v-model="selectedModel" :disabled="preparing" @change="switchModel">
            <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label }}</option>
          </select>
        </label>
        <input v-model="jobTarget" placeholder="输入求职目标" />
        <button :disabled="!session || !jobTarget.trim()" @click="addJobContext">
          添加求职目标
        </button>
        <button @click="refreshFiles">文件 {{ fileCount }} 个</button>
        <button class="download" :disabled="!resumeReady" @click="downloadResume">
          {{ resumeReady ? "下载简历" : "简历生成后可下载" }}
        </button>
      </template>
    </section>

    <BladeChat
      v-if="sessionId"
      :key="sessionId"
      :base-url="baUrl"
      :session-id="sessionId"
      :renderers="renderers"
      class="chat"
      @session-ready="onSessionReady"
      @error="(error) => (errorMessage = error.message)"
    />

    <section v-else class="empty">
      <h2>从目标岗位开始</h2>
      <p>助手会询问必要信息、拒绝虚构经历，并在确认后生成可下载的 Markdown 简历。</p>
    </section>
  </main>
</template>

<style scoped>
:global(body) { margin: 0; background: #f4f7fb; color: #172033; font-family: Inter, "PingFang SC", sans-serif; }
.page { width: min(1180px, calc(100vw - 48px)); margin: 0 auto; padding: 36px 0; }
header { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; }
.eyebrow { margin: 0 0 6px; color: #4965d6; font-weight: 700; }
h1 { margin: 0; font-size: 42px; }
.subtitle { color: #5f6b80; font-size: 18px; }
.status { margin-top: 10px; padding: 10px 14px; border-radius: 999px; background: #e7edff; color: #334eaf; }
.status.error { background: #fee9e7; color: #a12d24; }
.toolbar { display: flex; align-items: center; gap: 12px; min-height: 48px; margin: 20px 0 16px; }
.toolbar label { display: flex; align-items: center; gap: 8px; color: #5f6b80; }
button, select { border: 1px solid #cad2e1; border-radius: 9px; background: white; padding: 10px 14px; font: inherit; }
button { cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .55; }
.primary, .download:not(:disabled) { border-color: #4965d6; background: #4965d6; color: white; }
.chat { display: block; height: 680px; overflow: hidden; border: 1px solid #d8deea; border-radius: 16px; background: white; box-shadow: 0 14px 40px rgb(37 55 91 / 9%); }
.empty { display: grid; min-height: 500px; place-content: center; text-align: center; border: 1px dashed #b9c4d8; border-radius: 16px; background: white; }
.empty h2 { margin-bottom: 8px; font-size: 28px; }
.empty p { max-width: 620px; color: #667085; font-size: 17px; }
</style>
