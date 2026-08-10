// 单文件组件，copy 走就能用：把 Blade 智能体接到自己后端。令牌不出服务端。
// 只依赖 @blade-hq/agent-client；Node 22+ 可直接 `node server.ts`。
//
//   import { createAgentBridge } from "./agent-bridge.tsx"
//   const agent = createAgentBridge({ intent: "业务助手" })
//   createServer(async (req, res) => {
//     if (await agent.handle(req, res)) return   // 接管 /api/settings 、/api/chat
//     ...你自己的路由
//   }).listen(3000)
//
// 它替你处理了实测踩到的几个坑：
//   - connect() 返回时 socket 还在连，这时 send() 会被拒，第一句必丢
//   - 会话空闲后会掉线，之后发出去没人收，表现为"一直等不到回复"
//   - 一轮卡住会拖垮整段会话，所以有并发闸和超时，超时后直接丢掉这段会话
//   - 智能体读文件、跑命令的过程要转发给前端，否则界面上就是一片空白
// 前端配 AgentChatPanel.tsx，事件格式已经对齐。
import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { BladeClient, getTextContent } from "@blade-hq/agent-client"

export interface AgentBridgeOptions {
  /** 会话名，用户在 Blade 里看得到 */
  intent?: string
  /** 一轮最多等多久；卡住时靠它兜底 */
  turnTimeoutMs?: number
  /** 配置落盘位置，记得加进 .gitignore */
  configFile?: string
  /** 环境变量只当初始值，用户在界面上改的优先 */
  env?: { baseUrl?: string; token?: string }
  /**
   * 建会话时一起交上去的 Skill：让智能体会用你自己的系统。
   * name 必须是小写的「组织/名称」两段式，files 必须含根目录 SKILL.md。
   * 智能体在自己的沙盒里，所以 Skill 里写的接口地址必须是它访问得到的。
   */
  skills?: { name: string; files: { path: string; content: string }[] }[]
  /** 发给智能体之前插自己的业务逻辑：鉴权、审计、按当前用户拼数据 */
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
  // 一段会话同一时刻只能有一轮在跑。没有这个闸，第二个请求会挂在那里等。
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
      // 还没配过，用环境变量里的初始值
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

  // 复用同一个会话，智能体自己记得前面聊过什么
  async function conversationReady() {
    if (!conversation) {
      // 一次声明完整会话：Skill 跟着会话一起装好，不要自己写"先建会话再上传"的顺序
      const chat = await client!.sessions.create({
        intent: options.intent ?? "业务助手",
        ...(options.skills?.length ? { skills: options.skills } : {}),
      })
      conversation = { sessionId: chat.sessionId, chat }
    }
    // 每轮都确认一次：connect() 返回时 socket 还在连，空闲一段时间后也会掉线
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
          // 用列会话验令牌：这个接口在已发布的 SDK 包里一定有。
          // 不要用 client.models.list()——发布的 1.1.1 包没有 models，只有仓库源码里有。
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
        // 顺带解掉在途标记：卡住之后"重开一段对话"要能真的把应用救回来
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
        // 上一轮还没结束就直接说清楚，别让这个请求也挂上去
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
          // 回答是逐步长出来的，每次状态变化把新增那一段推给浏览器
          const unsubscribe = chat.subscribe(() => {
            const last = chat.getState().messages.at(-1)
            if (last?.role !== "assistant") return
            const full = getTextContent(last.content)
            if (full.length > pushed) {
              send("delta", { text: full.slice(pushed) })
              pushed = full.length
            }
          })
          // 智能体会去读文件、跑命令、查数据。这些过程要让用户看见，
          // 否则一个要跑几十秒的任务在界面上就是一片空白。
          const offs = [
            chat.on("toolCall", (e: any) => send("step", { phase: "start", name: e.toolCall.name })),
            chat.on("toolResult", (e: any) =>
              send("step", { phase: "done", name: e.toolCall.name, failed: Boolean(e.toolCall.error) }),
            ),
            chat.on("notification", (e: any) => send("note", { title: e.title, detail: e.detail, status: e.status })),
            chat.on("backgroundTask", (e: any) => send("note", { title: `后台任务 ${e.status}`, detail: e.command })),
          ]
          // 一定要有超时：智能体卡住时若干等下去，这段会话就再也回不了话了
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
          // 只有显式 false 才是拒收。别写成 if (!accepted)：
          // 有的 SDK 版本 send() 不返回值，会把正常发送误判成拒收。
          if (accepted === false) throw new Error("智能体当前无法接收消息，请稍后重试")
          const failure = await finished
          unsubscribe()
          for (const off of offs) off()
          if (failure) throw failure
          send("done", {})
        } catch (err) {
          send("failed", { error: (err as Error).message })
          // 卡住或出错的会话别留着：留着下一句还会排在它后面，用户会觉得应用整个坏了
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
