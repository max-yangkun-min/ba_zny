// 给合成账号准备「实时数据页面」截图用的合成内容：定时任务、记忆、协同空间。
// 只走产品接口，用合成账号的登录态（.auth/sample.json，先跑一次 `playwright test --project=setup`）。
// 可重复执行：按标题 / 内容查重，已有的不再创建。数据说明见 README「实时数据页面的合成数据」。
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { request } from "@playwright/test"
import { sampleAccountProblem } from "../lib/sample-account.mjs"

// 不从 lib/env.ts 取：旧版 Node 直接跑 .mjs 时加载不了 .ts。取法与 lib/env.ts 一致
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const envFile = join(packageRoot, ".env")
if (existsSync(envFile)) process.loadEnvFile(envFile)
const baseUrl = (process.env.BASELINE_BASE_URL?.trim() || "http://localhost:4173").replace(/\/+$/, "")
const sampleStatePath = join(packageRoot, ".auth", "sample.json")

// 定时任务一律停用：停用的任务不会被调度执行（不调用模型），也不会出现在日历上。
const TASKS = [
  { title: "每周整理待办要点", cron: "0 9 * * 1", prompt: "把上周待办清单里完成的事项整理成三条要点。" },
  { title: "每日检查待办清单", cron: "30 18 * * *", prompt: "检查待办清单里今天到期但还没完成的事项。" },
]

// 记忆一律停用：停用的记忆不会注入会话（S4 录制样本要求合成账号没有生效的记忆），
// 命中次数和「最近使用」也就不会随使用变化。
const MEMORIES = [
  { type: "feedback", content: "回复时先给结论，再分点列理由。" },
  { type: "feedback", content: "周报用三条要点概括，每条不超过一句话。" },
  { type: "experience", content: "待办清单网页的按钮文案统一用动词开头，例如「添加」「完成」。" },
]

const ROOM_NAME = "待办清单协同"
// 协同空间里只有合成账号自己，没有智能体成员，发言不会唤醒任何智能体。
const ROOM_MESSAGES = [
  "大家好，这里讨论待办清单网页的改版。",
  "首页先保留三栏布局，下周再看使用数据。",
]

const api = await request.newContext({ baseURL: baseUrl, storageState: sampleStatePath })

async function call(method, path, data) {
  const response = await api.fetch(path, { method, data })
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()} ${await response.text()}`)
  return response.json()
}

// 登录态可能过期或属于别的账号：必须正是 BASELINE_SAMPLE_ACCOUNT 且不是管理员，才往里写数据
const me = await call("GET", "/api/auth/me")
const problem = sampleAccountProblem(me, process.env.BASELINE_SAMPLE_ACCOUNT?.trim())
if (problem) throw new Error(`${problem}，合成数据只能建在普通权限的合成账号下`)

const tasks = await call("GET", "/api/scheduled-tasks")
for (const task of TASKS) {
  const body = { ...task, timezone: "Asia/Shanghai", enabled: false }
  const existing = tasks.find((t) => t.title === task.title)
  if (!existing) {
    await call("POST", "/api/scheduled-tasks", body)
    console.log("定时任务", task.title)
  } else {
    // 已有的也整条覆盖回停用的原样：它可能在界面上被启用或改过，不恢复就会被调度执行、截图也会变
    await call("PATCH", `/api/scheduled-tasks/${existing.id}`, body)
  }
}

const memories = (await call("GET", "/api/memories?limit=100")).items
for (const memory of MEMORIES) {
  let item = memories.find((m) => m.content === memory.content)
  if (!item) {
    item = await call("POST", "/api/memories", memory)
    console.log("记忆", memory.content)
  }
  // 内容是查重的依据，被改过类型的恢复原类型
  if (item.type !== memory.type) await call("PUT", `/api/memories/${item.id}`, { type: memory.type })
  if (!item.disabled) await call("PATCH", `/api/memories/${item.id}`, { disabled: true })
}

let room = (await call("GET", "/api/rooms")).items.find((r) => r.name === ROOM_NAME)
if (!room) {
  room = await call("POST", "/api/rooms", { name: ROOM_NAME })
  console.log("协同空间", ROOM_NAME)
}
// 同名空间可能是别人建的、或被拉进了智能体：往里发言会打扰别人或唤醒智能体，只复用自己建的、只有自己的空间
const detail = await call("GET", `/api/rooms/${room.id}`)
const others = detail.members.filter((m) => !m.removed_at && (m.kind !== "user" || m.owner_user_id !== me.id))
if (detail.created_by !== me.id || others.length) {
  throw new Error(`协同空间「${ROOM_NAME}」不是合成账号自己建的，或里面还有其他成员 / 智能体；请先在界面上处理后再运行`)
}
const sent = (await call("GET", `/api/rooms/${room.id}/messages?limit=50`)).items.map((m) => m.text)
for (const text of ROOM_MESSAGES) {
  if (sent.includes(text)) continue
  await call("POST", `/api/rooms/${room.id}/messages`, { text })
  console.log("协同消息", text)
}

await api.dispose()
