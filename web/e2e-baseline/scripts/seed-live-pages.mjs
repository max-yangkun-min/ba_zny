import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { request } from "@playwright/test"
import { sampleAccountProblem } from "../lib/sample-account.mjs"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const envFile = join(packageRoot, ".env")
if (existsSync(envFile)) process.loadEnvFile(envFile)
const baseUrl = (process.env.BASELINE_BASE_URL?.trim() || "http://localhost:4173").replace(/\/+$/, "")
const sampleStatePath = join(packageRoot, ".auth", "sample.json")

const MEMORIES = [
  { type: "feedback", content: "回复时先给结论，再分点列理由。" },
  { type: "feedback", content: "周报用三条要点概括，每条不超过一句话。" },
  { type: "experience", content: "待办清单网页的按钮文案统一用动词开头，例如「添加」「完成」。" },
]

const ROOM_NAME = "待办清单协同"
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

const me = await call("GET", "/api/auth/me")
const problem = sampleAccountProblem(me, process.env.BASELINE_SAMPLE_ACCOUNT?.trim())
if (problem) throw new Error(`${problem}，合成数据只能建在普通权限的合成账号下`)

const memories = (await call("GET", "/api/memories?limit=100")).items
for (const memory of MEMORIES) {
  let item = memories.find((m) => m.content === memory.content)
  if (!item) {
    item = await call("POST", "/api/memories", memory)
    console.log("记忆", memory.content)
  }
  if (item.type !== memory.type) await call("PUT", `/api/memories/${item.id}`, { type: memory.type })
  if (!item.disabled) await call("PATCH", `/api/memories/${item.id}`, { disabled: true })
}

let room = (await call("GET", "/api/rooms")).items.find((r) => r.name === ROOM_NAME)
if (!room) {
  room = await call("POST", "/api/rooms", { name: ROOM_NAME })
  console.log("协同空间", ROOM_NAME)
}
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
