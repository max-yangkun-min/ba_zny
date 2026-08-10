// 模式三：SDK 接后端。浏览器只跟自己的后端说话，由后端连 Blade。
// 好处是令牌不出服务端，而且发给智能体之前后端可以插业务逻辑、审计、限流。
//
// 跟模式一的关键差别：对话历史不归应用管，归智能体的会话管——
// 这里只维护一个 sessionId，重复用它就自然是多轮。
import { createServer } from "node:http"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { BladeClient, getTextContent } from "@blade-hq/agent-client"

const PORT = Number(process.env.PORT || 3000)
const CONFIG_DIR = fileURLToPath(new URL("./.data/", import.meta.url))
const CONFIG_FILE = `${CONFIG_DIR}config.json`

let config = {
  baseUrl: process.env.BLADE_AGENT_URL ?? "",
  token: process.env.BLADE_AGENT_TOKEN ?? "",
}
let client = null
let conversation = null // { sessionId, chat }
// 一段会话同一时刻只能有一轮在跑。没有这个闸，第二个请求会挂在那里等，
// 而且一旦某轮卡住，整个应用就再也回不了话。
let turnInFlight = false
const TURN_TIMEOUT_MS = 180_000

async function loadConfig() {
  try {
    config = { ...config, ...JSON.parse(await readFile(CONFIG_FILE, "utf-8")) }
  } catch {
    // 还没配过，用环境变量里的初始值
  }
  rebuildClient()
}

function rebuildClient() {
  // 一个地址只创建一个 client；改了配置就整体重建，并丢掉旧会话
  client = config.baseUrl && config.token
    ? new BladeClient({ baseUrl: config.baseUrl, token: config.token })
    : null
  conversation?.chat?.dispose()
  conversation = null
}

async function saveConfig(next) {
  config = next
  await mkdir(CONFIG_DIR, { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 })
  rebuildClient()
}

function maskToken(token) {
  if (!token) return ""
  return token.length <= 8 ? "****" : `${token.slice(0, 4)}****${token.slice(-4)}`
}

// 复用同一个会话，智能体自己记得前面聊过什么
async function getConversation() {
  if (!conversation) {
    const { session_id: sessionId } = await client.sessions.createSession("业务助手")
    const chat = await client.sessions.connect(sessionId)
    conversation = { sessionId, chat }
  }
  // 每轮都确认一次：connect() 返回时 socket 还在连，而且空闲一段时间后会掉线。
  // 这时候 send() 发出去没人收，表现为"一直等不到回复"，必须先等重连上。
  await waitForConnected(conversation.chat)
  return conversation
}

function waitForConnected(chat, timeoutMs = 20000) {
  if (chat.getState().connection === "connected") return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error("连接 Blade Agent 超时"))
    }, timeoutMs)
    const unsubscribe = chat.subscribe(() => {
      if (chat.getState().connection !== "connected") return
      clearTimeout(timer)
      unsubscribe()
      resolve()
    })
  })
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}")
}

const NOT_CONFIGURED = "还没有配置 Blade Agent，请到设置里填写服务地址和 API 令牌"

const server = createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const html = await readFile(fileURLToPath(new URL("./index.html", import.meta.url)))
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }

  if (req.method === "GET" && req.url === "/api/settings") {
    sendJson(res, 200, {
      baseUrl: config.baseUrl,
      tokenMasked: maskToken(config.token),
      configured: Boolean(client),
    })
    return
  }

  if (req.method === "PUT" && req.url === "/api/settings") {
    try {
      const body = await readBody(req)
      const next = {
        baseUrl: String(body.baseUrl ?? "").trim().replace(/\/$/, ""),
        token: body.token ? String(body.token).trim() : config.token,
      }
      if (!next.baseUrl || !next.token) return sendJson(res, 400, { error: "服务地址和 API 令牌都要填" })
      new URL(next.baseUrl)
      await saveConfig(next)
      sendJson(res, 200, { ok: true, tokenMasked: maskToken(next.token), configured: true })
    } catch (err) {
      sendJson(res, 400, { error: `保存失败：${err.message}` })
    }
    return
  }

  // 测试连接：令牌对不对当场就知道，不用等到第一次说话
  if (req.method === "POST" && req.url === "/api/settings/test") {
    if (!client) return sendJson(res, 503, { error: NOT_CONFIGURED })
    try {
      // 用列会话验证令牌：这个接口在已发布的 SDK 包里一定有。
      // 不要用 client.models.list()——发布的 1.1.1 包没有 models，只有仓库源码里有。
      const sessions = await client.sessions.listSessions()
      sendJson(res, 200, { ok: true, sessions: sessions.length })
    } catch (err) {
      sendJson(res, 502, { error: `连接失败：${err.message}` })
    }
    return
  }

  // 换一个会话 = 重新开一段对话
  if (req.method === "POST" && req.url === "/api/chat/reset") {
    conversation?.chat?.dispose()
    conversation = null
    // 顺带解掉在途标记：卡住之后"重开一段对话"要能真的把应用救回来
    turnInFlight = false
    sendJson(res, 200, { ok: true })
    return
  }

  if (req.method === "POST" && req.url === "/api/chat") {
    if (!client) return sendJson(res, 503, { error: NOT_CONFIGURED })
    let text
    try {
      text = String((await readBody(req)).message ?? "").trim()
      if (!text) return sendJson(res, 400, { error: "没有要发送的内容" })
    } catch (err) {
      return sendJson(res, 400, { error: `请求格式不对：${err.message}` })
    }

    // 上一轮还没结束就直接说清楚，别让这个请求也挂上去
    if (turnInFlight) {
      return sendJson(res, 409, { error: "上一条还在回复中，等它结束再发" })
    }
    turnInFlight = true

    // 业务逻辑插在这里：审计、限流、把当前用户能看的数据拼进去，都在令牌这一侧完成
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

    try {
      const { chat } = await getConversation()
      let pushed = 0
      // 智能体的回答是逐步长出来的，每次状态变化把新增那一段推给浏览器
      const unsubscribe = chat.subscribe(() => {
        const last = chat.getState().messages.at(-1)
        if (last?.role !== "assistant") return
        const full = getTextContent(last.content)
        if (full.length > pushed) {
          send("delta", { text: full.slice(pushed) })
          pushed = full.length
        }
      })

      // 智能体不是只会说话，它会去读文件、跑命令、查数据。这些过程要让用户看见，
      // 否则一个要跑几十秒的任务在界面上就是一片空白，用户只会以为卡住了。
      const offEvents = [
        chat.on("toolCall", (e) => send("step", { phase: "start", name: e.toolCall.name })),
        chat.on("toolResult", (e) =>
          send("step", { phase: "done", name: e.toolCall.name, failed: Boolean(e.toolCall.error) }),
        ),
        chat.on("notification", (e) => send("note", { title: e.title, detail: e.detail, status: e.status })),
        chat.on("backgroundTask", (e) => send("note", { title: `后台任务 ${e.status}`, detail: e.command })),
        chat.on("modeChange", (e) => send("note", { title: e.mode === "planning" ? "进入规划模式" : "进入干活模式" })),
      ]
      // 一定要有超时：智能体卡住时若干等下去，这段会话就再也回不了话了
      const finished = new Promise((resolve) => {
        const timer = setTimeout(() => {
          done(new Error(`等待智能体回复超过 ${TURN_TIMEOUT_MS / 1000} 秒`))
        }, TURN_TIMEOUT_MS)
        const done = (result) => {
          clearTimeout(timer)
          offEnd()
          offError()
          resolve(result)
        }
        const offEnd = chat.on("chatEnd", () => done(null))
        const offError = chat.on("error", (e) => done(new Error(e.message)))
      })

      const accepted = await chat.send(text)
      // 只有显式 false 才是服务端拒收（例如正在整理上下文）。
      // 别写成 if (!accepted)：有的 SDK 版本 send() 不返回值，会把正常发送误判成拒收。
      if (accepted === false) throw new Error("智能体当前无法接收消息，请稍后重试")
      const failure = await finished
      unsubscribe()
      for (const off of offEvents) off()
      if (failure) throw failure
      send("done", {})
    } catch (err) {
      send("failed", { error: err.message })
      // 卡住或出错的会话别留着：留着下一句还会排在它后面，用户会觉得应用整个坏了。
      // 丢掉之后下一句自动开新会话，代价是这一段的上下文没了，比一直不回话强。
      conversation?.chat?.dispose()
      conversation = null
    } finally {
      turnInFlight = false
    }
    res.end()
    return
  }

  sendJson(res, 404, { error: "not found" })
})

await loadConfig()
server.listen(PORT, "0.0.0.0", () => console.log(`http://0.0.0.0:${PORT}`))
