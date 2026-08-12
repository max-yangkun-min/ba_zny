// 单文件组件，copy 走就能用：直接调模型的后端。零依赖，Node 22+ 可直接 `node server.ts`。
//
//   import { createLlmChat } from "./llm-chat.tsx"
//   const llm = createLlmChat({ configFile: "./.data/config.json" })
//   createServer(async (req, res) => {
//     if (await llm.handle(req, res)) return   // 接管 /api/settings 、/api/llm/*
//     ...你自己的路由
//   }).listen(3000)
//
// 它负责两件事：模型服务的配置（存服务端、只回掩码），以及把
// /api/llm/chat/completions 原样转发到模型服务、只补上密钥。
//
// 这些接口自己没有鉴权。上线给多人用之前，务必在前面加一层你自己的登录校验——
// 否则任何能访问这个端口的人都能改配置、也能借你的密钥调模型。所以浏览器不持有密钥，而协议仍是标准的 OpenAI 接口——
// 前端配官方 SDK 的 ChatView（纯 LLM 模式）即可，见 LlmAssistantPane.tsx。
import { mkdir, readFile, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"

/** 允许转发到模型服务的路径。别放开成前缀匹配，理由见转发那段的注释。 */
const LLM_PROXY_ALLOWLIST = new Set(["chat/completions"])

export interface LlmChatOptions {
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

  /** 转发要原样的请求体，不能像 readBody 那样解析过再拼回去。 */
  async function readRaw(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString("utf8")
  }

  /**
   * 只有浏览器真能打开的 Blade 地址才配出现登录按钮。
   *
   * 沙盒里注入的是 `host.docker.internal` 这类只在容器内可解析的地址，直接给到前端
   * 的话，弹窗打开就是一片空白，用户完全不知道为什么登录不了。只挡这一个名字：
   * 离线部署常把 Blade 放在 blade.company.internal 这类私有域名下，浏览器解析得了。
   */
  function browserReachableBladeUrl(): string | null {
    if (!options.blade?.baseUrl) return null
    try {
      if (new URL(options.blade.baseUrl).hostname === "host.docker.internal") return null
      return options.blade.baseUrl
    } catch {
      return null
    }
  }

  // 回给浏览器的永远是掩码：用户能看出配没配、配的是哪一把，但拿不到原文
  const mask = (key: string) => (!key ? "" : key.length <= 8 ? "****" : `${key.slice(0, 4)}****${key.slice(-4)}`)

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
              const catalog = (await cat.json()) as {
                baseUrl?: string
                default?: string
                defaultServiceModel?: string
              }
              const discovered = catalog?.baseUrl
              if (typeof discovered === "string" && discovered.trim()) gateway = discovered.trim()
              // 要 defaultServiceModel 不要 default：后者是 Blade 内部标识，平台接了
              // 多个模型服务时带 `provider-xxx::` 前缀，发给网关只会回「模型不存在」。
              // 用 ?? 不是 ||：老 Blade 没有这个字段（undefined）才退回 default，
              // 新 Blade 给空串是在说「没有能直调的模型」，那就不该拿 default 顶上
              const discoveredModel = catalog?.defaultServiceModel ?? catalog?.default
              if (!model && typeof discoveredModel === "string" && discoveredModel.trim()) {
                model = discoveredModel.trim()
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
          // 改地址就必须同时给出这家服务自己的密钥。"留空=不改"配上换地址，等于把
          // 已经存着的密钥（登录之后就是用户的 Blade PAT）发给一个新地址——这份脚手架
          // 没有鉴权，任何能访问端口的人都能用这一手把令牌骗走。
          if (config.baseUrl && nextBaseUrl !== config.baseUrl && !body.apiKey) {
            sendJson(res, 400, {
              error: "换模型服务地址时要同时填这家服务自己的密钥，已保存的密钥不会跟着换过去",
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
          await save({ ...next, authMode: body.apiKey ? "custom" : config.authMode })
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
            defaultServiceModel?: string
            models?: { id: string; label?: string; serviceModelId?: string }[]
          }
          const items = data.models ?? []
          // 提交的是 serviceModelId（网关认的名字），不是 id（Blade 内部标识）；
          // serviceModelId 为空的模型不在这个网关上，列出来只会让用户选到调不通的。
          // 老 Blade 整个字段都没有，那时只能原样列 id，否则一个都剩不下
          const hasServiceNames = items.some((m) => m.serviceModelId !== undefined)
          sendJson(res, 200, {
            default: data.defaultServiceModel ?? data.default ?? "",
            models: (hasServiceNames ? items.filter((m) => Boolean(m.serviceModelId)) : items).map(
              (m) => ({ id: (hasServiceNames ? m.serviceModelId : m.id) as string, label: m.label || m.id }),
            ),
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

      // 模型请求原样转发，只补上密钥。协议保持标准 OpenAI，所以前端可以直接用
      // 官方 SDK 的 ChatView（纯 LLM 模式），不需要为这个应用专门写一套契约。
      // 工具调用也因此留在前端：模型返回 tool_calls，前端执行后按标准回喂。
      if (url.startsWith("/api/llm/")) {
        // 只放行对话这一个接口，且只允许 POST。转发别人送来的路径等于把这台服务
        // 变成一个带着密钥的开放代理：`/api/llm/%2e%2e/…` 一折叠就能打到网关上的
        // 任意端点，而这份脚手架本身没有任何鉴权。
        const upstreamPath = url.slice("/api/llm/".length)
        if (req.method !== "POST" || !LLM_PROXY_ALLOWLIST.has(upstreamPath)) {
          sendJson(res, 404, { error: "这个接口不开放转发" })
          return true
        }
        if (!configured()) {
          sendJson(res, 503, { error: NOT_CONFIGURED })
          return true
        }
        const target = `${config.baseUrl.replace(/\/$/, "")}/${upstreamPath}`
        let upstream: Response
        try {
          upstream = await fetch(target, {
            method: req.method,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
            body: req.method === "GET" || req.method === "HEAD" ? undefined : await readRaw(req),
          })
        } catch (err) {
          // fetch 抛出来的原始信息是 "fetch failed"，看不出是哪台服务连不上。
          // 离线环境里地址配错是最常见的故障，这里必须把地址显示出来。
          const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message
          sendJson(res, 502, { error: `连不上模型服务 ${target}：${cause}` })
          return true
        }
        res.writeHead(upstream.status, {
          "Content-Type": upstream.headers.get("content-type") ?? "application/json",
          "Cache-Control": "no-cache",
        })
        if (upstream.body) {
          for await (const chunk of upstream.body) res.write(chunk)
        }
        res.end()
        return true
      }

      return false
    },
  }
}
