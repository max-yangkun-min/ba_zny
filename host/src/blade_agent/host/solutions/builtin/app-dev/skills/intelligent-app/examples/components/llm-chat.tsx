// 单文件组件，copy 走就能用：直接调模型的后端。零依赖，Node 22+ 可直接 `node server.ts`。
//
//   import { createLlmChat } from "./llm-chat.tsx"
//   const llm = createLlmChat({ systemPrompt: "你是订单业务助手，用简体中文简短回答。" })
//   createServer(async (req, res) => {
//     if (await llm.handle(req, res)) return   // 接管 /api/settings 、/api/chat
//     ...你自己的路由
//   }).listen(3000)
//
// 它负责三件事：模型服务的配置（存服务端、只回掩码）、流式转发、失败如实上报。
// 前端配 AgentChatPanel.tsx，事件格式已经对齐。
import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"

/** 让模型能回调你自己的系统：声明函数 + 给出本地实现，组件负责跑完整个调用回合 */
export interface LlmTool {
  name: string
  description: string
  /** JSON Schema，描述参数 */
  parameters: Record<string, unknown>
  /** 真正去查你自己业务接口的地方 */
  run: (args: Record<string, unknown>) => Promise<unknown> | unknown
}

export interface LlmChatOptions {
  /** 应用自己的身份和规矩 */
  systemPrompt: string
  /**
   * 模型能调的业务函数。直接调模型这一路没有智能体，所以"回调自己的系统"靠 function calling：
   * 模型决定要调，组件在服务端执行你的 run，再把结果喂回去让它接着说。
   */
  tools?: LlmTool[]
  /** 只把最近若干轮发给模型：越长越贵，也越容易超上下文 */
  maxTurns?: number
  /** 配置落盘位置，记得加进 .gitignore */
  configFile?: string
  /** 环境变量只当初始值，用户在界面上改的优先 */
  env?: { baseUrl?: string; apiKey?: string; model?: string }
}

export interface LlmChat {
  /** 命中并处理返回 true；没命中返回 false，交给你自己的路由 */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
}

interface Config {
  baseUrl: string
  apiKey: string
  model: string
}

const NOT_CONFIGURED = "还没有配置模型服务，请到设置里填写地址、密钥和模型名"

export function createLlmChat(options: LlmChatOptions): LlmChat {
  const maxTurns = options.maxTurns ?? 20
  const configFile = options.configFile ?? new URL("./.data/llm-config.json", `file://${process.cwd()}/`).pathname
  let config: Config = {
    baseUrl: options.env?.baseUrl ?? "",
    apiKey: options.env?.apiKey ?? "",
    model: options.env?.model ?? "",
  }
  let loaded = false

  async function load() {
    if (loaded) return
    loaded = true
    try {
      config = { ...config, ...JSON.parse(await readFile(configFile, "utf-8")) }
    } catch {
      // 还没配过，用环境变量里的初始值
    }
  }

  async function save(next: Config) {
    config = next
    await mkdir(configFile.replace(/\/[^/]+$/, ""), { recursive: true })
    await writeFile(configFile, JSON.stringify(next, null, 2), { mode: 0o600 })
  }

  const configured = () => Boolean(config.baseUrl && config.apiKey && config.model)

  // 回给浏览器的永远是掩码：用户能看出配没配、配的是哪一把，但拿不到原文
  const mask = (key: string) => (!key ? "" : key.length <= 8 ? "****" : `${key.slice(0, 4)}****${key.slice(-4)}`)

  const toolSpecs = (options.tools ?? []).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))

  async function callModel(messages: unknown[], stream: boolean): Promise<Response> {
    const url = `${config.baseUrl.replace(/\/$/, "")}/chat/completions`
    let resp: Response
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          messages,
          stream,
          ...(toolSpecs.length ? { tools: toolSpecs } : {}),
        }),
      })
    } catch (err) {
      // fetch 抛出来的原始信息是 "fetch failed"，看不出是哪台服务连不上。
      // 离线环境里地址配错是最常见的故障，这里必须把地址显示出来。
      const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message
      throw new Error(`连不上模型服务 ${url}：${cause}`)
    }
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 200)
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`模型服务拒绝了密钥（${resp.status}），请到设置里检查密钥`)
      }
      throw new Error(`模型服务返回 ${resp.status}：${detail}`)
    }
    return resp
  }

  async function* deltas(resp: Response): AsyncGenerator<string> {
    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith("data:")) continue
        const payload = trimmed.slice(5).trim()
        if (payload === "[DONE]") return
        try {
          const delta = JSON.parse(payload).choices?.[0]?.delta?.content
          if (delta) yield delta as string
        } catch {
          // 心跳或半行，忽略
        }
      }
    }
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
        sendJson(res, 200, {
          baseUrl: config.baseUrl,
          model: config.model,
          apiKeyMasked: mask(config.apiKey),
          configured: configured(),
        })
        return true
      }

      // 密钥留空表示不改动，用户改个模型名不用把密钥重敲一遍
      if (req.method === "PUT" && url === "/api/settings") {
        try {
          const body = await readBody(req)
          const next: Config = {
            baseUrl: String(body.baseUrl ?? "").trim(),
            model: String(body.model ?? "").trim(),
            apiKey: body.apiKey ? String(body.apiKey).trim() : config.apiKey,
          }
          if (!next.baseUrl || !next.model || !next.apiKey) {
            sendJson(res, 400, { error: "地址、密钥和模型名都要填" })
            return true
          }
          new URL(next.baseUrl) // 地址不合法就当场报错，别等到对话时才失败
          await save(next)
          sendJson(res, 200, { ok: true, apiKeyMasked: mask(next.apiKey), configured: true })
        } catch (err) {
          sendJson(res, 400, { error: `保存失败：${(err as Error).message}` })
        }
        return true
      }

      // 让用户当场知道配对没配对，而不是等到第一次说话才发现
      if (req.method === "POST" && url === "/api/settings/test") {
        if (!configured()) {
          sendJson(res, 503, { error: NOT_CONFIGURED })
          return true
        }
        try {
          await (await callModel([{ role: "user", content: "回复一个字：好" }], false)).json()
          sendJson(res, 200, { ok: true })
        } catch (err) {
          sendJson(res, 502, { error: (err as Error).message })
        }
        return true
      }

      if (req.method === "POST" && url === "/api/chat") {
        if (!configured()) {
          sendJson(res, 503, { error: NOT_CONFIGURED })
          return true
        }
        let history: { role: string; content: string }[]
        try {
          const body = await readBody(req)
          history = Array.isArray(body.messages) ? (body.messages as typeof history) : []
          if (history.length === 0) {
            sendJson(res, 400, { error: "没有要发送的内容" })
            return true
          }
        } catch (err) {
          sendJson(res, 400, { error: `请求格式不对：${(err as Error).message}` })
          return true
        }

        // 工具回合会往里追加 assistant 的 tool_calls 和 tool 结果，所以放宽类型
        const messages: Record<string, unknown>[] = [
          { role: "system", content: options.systemPrompt },
          ...history.slice(-maxTurns).map((m) => ({ role: m.role, content: m.content })),
        ]

        // 一旦开始流式就已经回了 200，后面的失败只能通过事件告诉前端
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        try {
          // 先给模型一次机会决定要不要调业务函数；调了就把结果喂回去，再流式作答。
          // 过程用 step 事件报出去，用户看得见它查了什么，和智能体那一路的界面一致。
          if (toolSpecs.length) {
            const decision = await (await callModel(messages, false)).json()
            const calls = decision.choices?.[0]?.message?.tool_calls ?? []
            if (calls.length) {
              // 只把最小结构传回去：网关返回的 assistant 消息里常带它自己不接受的字段
              // （reasoning、多余的 role 等），原样回传会被判成非法请求。
              messages.push({
                role: "assistant",
                content: decision.choices[0].message?.content ?? null,
                tool_calls: calls.map((c: any) => ({
                  id: c.id,
                  type: "function",
                  function: { name: c.function?.name, arguments: c.function?.arguments ?? "{}" },
                })),
              })
              for (const call of calls) {
                const tool = options.tools!.find((t) => t.name === call.function?.name)
                send("step", { phase: "start", name: call.function?.name ?? "unknown" })
                let result: unknown
                let failed = false
                try {
                  if (!tool) throw new Error(`没有这个函数：${call.function?.name}`)
                  result = await tool.run(JSON.parse(call.function.arguments || "{}"))
                } catch (err) {
                  failed = true
                  result = { error: (err as Error).message }
                }
                send("step", { phase: "done", name: call.function?.name ?? "unknown", failed })
                messages.push({
                  role: "tool",
                  tool_call_id: call.id,
                  content: typeof result === "string" ? result : JSON.stringify(result),
                })
              }
            }
          }
          for await (const delta of deltas(await callModel(messages, true))) send("delta", { text: delta })
          send("done", {})
        } catch (err) {
          send("failed", { error: (err as Error).message })
        }
        res.end()
        return true
      }

      return false
    },
  }
}
