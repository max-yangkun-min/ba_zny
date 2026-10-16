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

const LLM_PROXY_ALLOWLIST = new Set(["chat/completions"])

export interface LlmChatOptions {
  blade?: {
    baseUrl: string
    gatewayUrl?: string
    model?: string
  }
  configFile?: string
  env?: { baseUrl?: string; apiKey?: string; model?: string }
}

export interface LlmChat {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
}

interface Config {
  baseUrl: string
  apiKey: string
  model: string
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
    }
  }

  async function save(next: Config) {
    config = next
    await mkdir(configFile.replace(/\/[^/]+$/, ""), { recursive: true })
    await writeFile(configFile, JSON.stringify(next, null, 2), { mode: 0o600 })
  }

  const configured = () => Boolean(config.baseUrl && config.apiKey && config.model)

  async function readRaw(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString("utf8")
  }

  function browserReachableBladeUrl(): string | null {
    if (!options.blade?.baseUrl) return null
    try {
      if (new URL(options.blade.baseUrl).hostname === "host.docker.internal") return null
      return options.blade.baseUrl
    } catch {
      return null
    }
  }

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
          bladeLogin: browserReachableBladeUrl() ? { baseUrl: browserReachableBladeUrl() } : null,
        })
        return true
      }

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
          const data = (await resp.json()) as { access_token?: string; detail?: unknown }
          if (!resp.ok || !data.access_token) {
            const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail ?? "")
            throw new Error(detail || `换取失败（${resp.status}）`)
          }
          let gateway = options.blade.gatewayUrl ?? ""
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
              const discoveredModel = catalog?.defaultServiceModel ?? catalog?.default
              if (!model && typeof discoveredModel === "string" && discoveredModel.trim()) {
                model = discoveredModel.trim()
              }
            }
          } catch {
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

      if (req.method === "PUT" && url === "/api/settings") {
        try {
          const body = await readBody(req)
          const nextBaseUrl = String(body.baseUrl ?? "").trim()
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
          new URL(next.baseUrl)

          await save({ ...next, authMode: body.apiKey ? "custom" : config.authMode })
          sendJson(res, 200, { ok: true, apiKeyMasked: mask(next.apiKey), configured: true })
        } catch (err) {
          sendJson(res, 400, { error: `保存失败：${(err as Error).message}` })
        }
        return true
      }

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
          const hasServiceNames = items.some((m) => m.serviceModelId !== undefined)
          sendJson(res, 200, {
            default: data.defaultServiceModel ?? data.default ?? "",
            models: (hasServiceNames ? items.filter((m) => Boolean(m.serviceModelId)) : items).map(
              (m) => ({ id: (hasServiceNames ? m.serviceModelId : m.id) as string, label: m.label || m.id }),
            ),
          })
        } catch (err) {
          sendJson(res, 200, { models: [], error: (err as Error).message })
        }
        return true
      }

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

      if (url.startsWith("/api/llm/")) {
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
