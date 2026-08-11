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
   * 默认走「登录取 Key」：用户点一下跳到 Blade 授权页，回来就配好了，一个字不用填。
   * 拿到的 PAT 同时也是 LLM Gateway 认的凭据，所以不用另外申请模型服务密钥。
   * 填了这两项才会出现这个入口；只对接别家模型服务时可以不填，退回手工填写。
   */
  blade?: {
    /** Blade Agent 服务地址，授权页在它上面（形如 http://主机:8020） */
    baseUrl: string
    /**
     * LLM Gateway 地址，登录成功后自动填进模型服务地址。
     * 一般不用填：登录后会问 Blade 要（GET /api/config/models 的 baseUrl，就是
     * Blade 自己在用的那个网关）。只有对着老版本 Blade 时才需要这个兜底。
     * **别猜端口**——不同部署不一样（实测有 30000 也有 31000），推不出来。
     */
    gatewayUrl?: string
    /** 登录后默认用哪个模型；不填就用 Blade 模型目录里的默认模型 */
    model?: string
  }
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
  /** blade = 登录取的 Key；custom = 用户自己填的 */
  authMode?: "blade" | "custom"
}

const NOT_CONFIGURED = "还没有配置模型服务，请到设置里填写地址、密钥和模型名"

export function createLlmChat(options: LlmChatOptions): LlmChat {
  const maxTurns = options.maxTurns ?? 20
  const configFile = options.configFile ?? new URL("./.data/llm-config.json", `file://${process.cwd()}/`).pathname
  let config: Config = {
    baseUrl: options.env?.baseUrl ?? "",
    apiKey: options.env?.apiKey ?? "",
    model: options.env?.model ?? "",
    authMode: "custom",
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

  /**
   * 只有浏览器真能打开的 Blade 地址才配出现登录按钮。
   *
   * 沙盒里注入的是 `host.docker.internal` 这类只在容器内可解析的地址，直接给到前端
   * 的话，弹窗打开就是一片空白，用户完全不知道为什么登录不了。
   */
  function browserReachableBladeUrl(): string | null {
    if (!options.blade?.baseUrl) return null
    try {
      const host = new URL(options.blade.baseUrl).hostname
      // 只挡确定只在容器内可解析的那个名字。离线部署常把 Blade 放在
      // blade.company.internal 这类私有域名下，用户的浏览器解析得了——一竿子打死
      // 会让他们平白失去一键登录。
      if (host === "host.docker.internal") return null
      return options.blade.baseUrl
    } catch {
      return null
    }
  }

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
          authMode: config.authMode ?? "custom",
          // 面板据此决定要不要显示「用 Blade 账号登录」按钮
          bladeLogin: browserReachableBladeUrl() ? { baseUrl: browserReachableBladeUrl() } : null,
        })
        return true
      }

      // 登录取 Key：浏览器只经手一次性 code，PAT 由这里去换，全程不进浏览器。
      // 流程见 server/routes/sdk_auth.py：authorize 弹窗 → postMessage code → 这里兑换。
      if (req.method === "POST" && url === "/api/settings/blade-login") {
        if (!options.blade) {
          sendJson(res, 400, { error: "本应用没有配置 Blade 登录" })
          return true
        }
        try {
          const body = await readBody(req)
          const clientOrigin = String(body.clientOrigin ?? "")
          const resp = await fetch(`${options.blade.baseUrl.replace(/\/$/, "")}/api/auth/sdk/token`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              // 兑换接口要求 Origin 与 client_origin 一致。浏览器会自动带，
              // 从服务端换就得自己补上，否则报 missing_request_origin。
              Origin: clientOrigin,
            },
            body: JSON.stringify({
              code: body.code,
              state: body.state,
              client_origin: clientOrigin,
            }),
          })
          // 返回字段是 access_token，不是 token
          const data = (await resp.json()) as { access_token?: string; detail?: unknown }
          if (!resp.ok || !data.access_token) {
            // detail 可能是对象（校验错误），直接拼会变成 [object Object]
            const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail ?? "")
            throw new Error(detail || `换取失败（${resp.status}）`)
          }
          // 地址和模型都不写死：问 Blade 的模型目录要。baseUrl 就是 Blade 自己在用的
          // 那个网关，普通用户也读得到，所以不用管理员权限，也不用每套部署单独配一遍。
          let gateway = options.blade.gatewayUrl ?? ""
          // 只有本来就是 Blade 登录态才复用已保存的模型；从别家服务切过来时那个
          // 模型名在 Blade 上多半不存在，得用平台目录给的默认值
          let model = options.blade.model || (config.authMode === "blade" ? config.model : "")
          try {
            const cat = await fetch(`${options.blade.baseUrl.replace(/\/$/, "")}/api/config/models`, {
              headers: { Authorization: `Bearer ${data.access_token}` },
            })
            if (cat.ok) {
              const catalog = (await cat.json()) as { baseUrl?: string; default?: string }
              const discovered = catalog?.baseUrl
              if (typeof discovered === "string" && discovered.trim()) gateway = discovered.trim()
              if (!model && typeof catalog?.default === "string" && catalog.default.trim()) {
                model = catalog.default.trim()
              }
            }
          } catch {
            // 问不到就用部署配置，不影响登录本身
          }
          if (!gateway) {
            throw new Error(
              "登录成功，但没能确定模型服务地址：这套 Blade 没有返回模型服务地址，" +
                "也没有给应用配 gatewayUrl。请在下面手工填写服务地址。",
            )
          }
          await save({ baseUrl: gateway, apiKey: data.access_token, model, authMode: "blade" })
          if (!model) {
            sendJson(res, 200, {
              ok: true,
              apiKeyMasked: mask(data.access_token),
              configured: configured(),
              warning: "已配好地址和密钥，但没取到默认模型，请在下面填模型名",
            })
            return true
          }
          sendJson(res, 200, { ok: true, apiKeyMasked: mask(data.access_token), configured: configured() })
        } catch (err) {
          sendJson(res, 502, { error: `登录失败：${(err as Error).message}` })
        }
        return true
      }

      // 密钥留空表示不改动，用户改个模型名不用把密钥重敲一遍
      if (req.method === "PUT" && url === "/api/settings") {
        try {
          const body = await readBody(req)
          const nextBaseUrl = String(body.baseUrl ?? "").trim()
          // 登录拿到的是 Blade 的 PAT，只能发给 Blade 那个网关。用户把地址改到别家
          // 服务却留空密钥时，"留空=不改"会把 PAT 当成新服务的密钥发出去，等于把
          // 账号令牌泄露给外部地址——这种情况必须让他填新密钥。
          // 判据只看"地址变没变、有没有给新密钥"，不看 authMode：只改模型的那一次
          // 保存会把 authMode 刷成 custom，再依赖它就漏了。
          if (config.baseUrl && nextBaseUrl !== config.baseUrl && !body.apiKey) {
            sendJson(res, 400, {
              error: "换到别的模型服务时要填这家服务自己的密钥，登录拿到的凭据只对 Blade 有效",
            })
            return true
          }
          const next: Config = {
            baseUrl: nextBaseUrl,
            model: String(body.model ?? "").trim(),
            apiKey: body.apiKey ? String(body.apiKey).trim() : config.apiKey,
          }
          if (!next.baseUrl || !next.model || !next.apiKey) {
            sendJson(res, 400, { error: "地址、密钥和模型名都要填" })
            return true
          }
          new URL(next.baseUrl) // 地址不合法就当场报错，别等到对话时才失败
          // 只有真的换了密钥才不再算"登录取的 Key"。沿用登录拿到的 PAT 时必须保住
          // blade 标记，否则界面会把它显示成用户自己填的密钥。
          const authMode = body.apiKey ? "custom" : config.authMode
          await save({ ...next, authMode })
          sendJson(res, 200, { ok: true, apiKeyMasked: mask(next.apiKey), configured: true })
        } catch (err) {
          sendJson(res, 400, { error: `保存失败：${(err as Error).message}` })
        }
        return true
      }

      // 模型列表：登录之后就能列出这套平台上能用的模型，别让用户手打模型名。
      // 只有走 Blade 登录时才有得列——自定义模型服务的模型名只能自己填。
      if (req.method === "GET" && url === "/api/settings/models") {
        if (!options.blade || config.authMode !== "blade" || !config.apiKey) {
          sendJson(res, 200, { models: [] })
          return true
        }
        try {
          const resp = await fetch(`${options.blade.baseUrl.replace(/\/$/, "")}/api/config/models`, {
            headers: { Authorization: `Bearer ${config.apiKey}` },
          })
          if (!resp.ok) throw new Error(`模型目录返回 ${resp.status}`)
          const data = (await resp.json()) as {
            default?: string
            models?: { id: string; label?: string }[]
          }
          sendJson(res, 200, {
            default: data.default ?? "",
            models: (data.models ?? []).map((m) => ({ id: m.id, label: m.label || m.id })),
          })
        } catch (err) {
          // 列不出来不算致命：面板会退回手工输入
          sendJson(res, 200, { models: [], error: (err as Error).message })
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
