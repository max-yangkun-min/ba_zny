import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { BladeClient, getTextContent } from "@blade-hq/agent-client"

export interface AgentBridgeOptions {
  intent?: string
  turnTimeoutMs?: number
  configFile?: string
  env?: { baseUrl?: string; token?: string }
  skills?: { name: string; files: { path: string; content: string }[] }[]
  beforeSend?: (message: string) => string | Promise<string>
}

export interface AgentBridge {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
}

const NOT_CONFIGURED = "还没有配置 Blade Agent，请到设置里填写服务地址和 API 令牌"

export function createAgentBridge(options: AgentBridgeOptions = {}): AgentBridge {
  const turnTimeoutMs = options.turnTimeoutMs ?? 180_000
  const configFile = options.configFile ?? new URL("./.data/agent-config.json", `file://${process.cwd()}/`).pathname
  let config = { baseUrl: options.env?.baseUrl ?? "", token: options.env?.token ?? "" }
  let client: BladeClient | null = null
  let conversation: { sessionId: string; chat: any } | null = null
  let turnInFlight = false
  let loaded = false

  function rebuild() {
    client = config.baseUrl && config.token ? new BladeClient({ baseUrl: config.baseUrl, token: config.token }) : null
    conversation?.chat?.dispose?.()
    conversation = null
    turnInFlight = false
  }

  async function load() {
    if (loaded) return
    loaded = true
    try {
      config = { ...config, ...JSON.parse(await readFile(configFile, "utf-8")) }
    } catch {
    }
    rebuild()
  }

  async function save(next: typeof config) {
    config = next
    await mkdir(configFile.replace(/\/[^/]+$/, ""), { recursive: true })
    await writeFile(configFile, JSON.stringify(next, null, 2), { mode: 0o600 })
    rebuild()
  }

  const mask = (t: string) => (!t ? "" : t.length <= 8 ? "****" : `${t.slice(0, 4)}****${t.slice(-4)}`)

  function waitForConnected(chat: any): Promise<void> {
    if (chat.getState().connection === "connected") return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error("连接 Blade Agent 超时"))
      }, 20_000)
      const off = chat.subscribe(() => {
        if (chat.getState().connection !== "connected") return
        clearTimeout(timer)
        off()
        resolve()
      })
    })
  }

  async function conversationReady() {
    if (!conversation) {
      const chat = await client!.sessions.create({
        intent: options.intent ?? "业务助手",
        ...(options.skills?.length ? { skills: options.skills } : {}),
      })
      conversation = { sessionId: chat.sessionId, chat }
    }
    await waitForConnected(conversation.chat)
    return conversation
  }

  function sendJson(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(body))
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}")
  }

  return {
    async handle(req, res) {
      await load()
      const url = req.url ?? ""

      if (req.method === "GET" && url === "/api/settings") {
        sendJson(res, 200, { baseUrl: config.baseUrl, tokenMasked: mask(config.token), configured: Boolean(client) })
        return true
      }

      if (req.method === "PUT" && url === "/api/settings") {
        try {
          const body = await readBody(req)
          const next = {
            baseUrl: String(body.baseUrl ?? "").trim().replace(/\/$/, ""),
            token: body.token ? String(body.token).trim() : config.token,
          }
          if (!next.baseUrl || !next.token) {
            sendJson(res, 400, { error: "服务地址和 API 令牌都要填" })
            return true
          }
          new URL(next.baseUrl)
          await save(next)
          sendJson(res, 200, { ok: true, tokenMasked: mask(next.token), configured: true })
        } catch (err) {
          sendJson(res, 400, { error: `保存失败：${(err as Error).message}` })
        }
        return true
      }

      if (req.method === "POST" && url === "/api/settings/test") {
        if (!client) {
          sendJson(res, 503, { error: NOT_CONFIGURED })
          return true
        }
        try {
          const sessions = await client.sessions.listSessions()
          sendJson(res, 200, { ok: true, detail: `当前有 ${sessions.length} 个会话` })
        } catch (err) {
          sendJson(res, 502, { error: `连接失败：${(err as Error).message}` })
        }
        return true
      }

      if (req.method === "POST" && url === "/api/chat/reset") {
        conversation?.chat?.dispose?.()
        conversation = null
        turnInFlight = false
        sendJson(res, 200, { ok: true })
        return true
      }

      if (req.method === "POST" && url === "/api/chat") {
        if (!client) {
          sendJson(res, 503, { error: NOT_CONFIGURED })
          return true
        }
        let text: string
        try {
          text = String((await readBody(req)).message ?? "").trim()
          if (!text) {
            sendJson(res, 400, { error: "没有要发送的内容" })
            return true
          }
        } catch (err) {
          sendJson(res, 400, { error: `请求格式不对：${(err as Error).message}` })
          return true
        }
        if (turnInFlight) {
          sendJson(res, 409, { error: "上一条还在回复中，等它结束再发" })
          return true
        }
        turnInFlight = true

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

        try {
          const { chat } = await conversationReady()
          let pushed = 0
          const unsubscribe = chat.subscribe(() => {
            const last = chat.getState().messages.at(-1)
            if (last?.role !== "assistant") return
            const full = getTextContent(last.content)
            if (full.length > pushed) {
              send("delta", { text: full.slice(pushed) })
              pushed = full.length
            }
          })
          const offs = [
            chat.on("toolCall", (e: any) => send("step", { phase: "start", name: e.toolCall.name })),
            chat.on("toolResult", (e: any) =>
              send("step", { phase: "done", name: e.toolCall.name, failed: Boolean(e.toolCall.error) }),
            ),
            chat.on("notification", (e: any) => send("note", { title: e.title, detail: e.detail, status: e.status })),
            chat.on("backgroundTask", (e: any) => send("note", { title: `后台任务 ${e.status}`, detail: e.command })),
          ]
          const finished = new Promise<Error | null>((resolve) => {
            const timer = setTimeout(() => done(new Error(`等待智能体回复超过 ${turnTimeoutMs / 1000} 秒`)), turnTimeoutMs)
            const done = (result: Error | null) => {
              clearTimeout(timer)
              offEnd()
              offError()
              resolve(result)
            }
            const offEnd = chat.on("chatEnd", () => done(null))
            const offError = chat.on("error", (e: any) => done(new Error(e.message)))
          })

          const payload = options.beforeSend ? await options.beforeSend(text) : text
          const accepted = await chat.send(payload)
          if (accepted === false) throw new Error("智能体当前无法接收消息，请稍后重试")
          const failure = await finished
          unsubscribe()
          for (const off of offs) off()
          if (failure) throw failure
          send("done", {})
        } catch (err) {
          send("failed", { error: (err as Error).message })
          conversation?.chat?.dispose?.()
          conversation = null
        } finally {
          turnInFlight = false
        }
        res.end()
        return true
      }

      return false
    },
  }
}
