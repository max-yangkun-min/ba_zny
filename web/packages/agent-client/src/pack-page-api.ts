import type { BladeClient } from "./blade-client"
import type { ChatCompletionRequest } from "./resources/llm"
import type { PackPermission } from "./resources/profile"

export interface PackPageApiRequest {
  method: "GET" | "POST"
  path: string
  query?: Record<string, string | number | boolean>
  body?: unknown
}
export interface PackPageApiResponse {
  status: number
  data: unknown
}
export interface PackPageCompletionRequest {
  messages: ChatCompletionRequest["messages"]
  model?: string
  temperature?: number
  max_tokens?: number
}

const maxRequestBytes = 256 * 1024
const maxResponseBytes = 2 * 1024 * 1024
const cacheMs = 5000
const getBurst = 20
const getTimeoutMs = 10_000
const busy = () => new Error("调用太频繁，请稍后再试")

function validatePath(path: unknown): path is string {
  if (typeof path !== "string" || !path.startsWith("/api/")) return false
  return !(/[?#\\\s\p{Cc}]|\.\.|\/\/|%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/iu.test(path)
    || path.split("/").some((segment) => segment === "."))
}

function matches(pattern: string, path: string): boolean {
  const parts = pattern.split("/")
  const requested = path.split("/")
  return parts.length === requested.length && parts.every((part, i) =>
    part === requested[i] || (/^\{\w+\}$/.test(part) && !!requested[i]))
}

function queryParams(input: unknown, allowed: readonly string[] = []): URLSearchParams {
  const params = new URLSearchParams()
  if (input === undefined) return params
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("查询参数无效")
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.includes(key)) throw new Error(`不支持查询参数「${key}」`)
    if (!(typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value))) {
      throw new Error("查询参数无效")
    }
    params.append(key, String(value))
  }
  params.sort()
  return params
}

async function readJSON(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) {
    signal.throwIfAborted()
    return null
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let json = ""
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    signal.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxResponseBytes) {
        cancel()
        throw new Error("返回内容过大")
      }
      json += decoder.decode(value, { stream: true })
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
  try {
    return JSON.parse(json + decoder.decode())
  } catch {
    return null
  }
}

type Route = PackPermission["routes"][number]
type Fields = NonNullable<Route["response"]>

function projectObject(value: unknown, fields: Fields): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(fields)
    .filter(([key]) => Object.hasOwn(source, key))
    .map(([key, field]) => [key, projectResponse(source[key], field)]))
}

function projectResponse(value: unknown, fields: Fields | null): unknown {
  if (fields === null) {
    return typeof value === "string" || typeof value === "boolean" || typeof value === "number" ? value : null
  }
  return Array.isArray(value) ? value.map((item) => projectObject(item, fields)) : projectObject(value, fields)
}

export function packPermissionError(name?: string): Error {
  return new Error(`这个小程序没有使用该接口的权限${name ? `（需要 ${name}）` : ""}`)
}

export function createPackPageApi(
  client: BladeClient,
  permissions: readonly PackPermission[],
  catalog: readonly PackPermission[],
  signal: AbortSignal,
) {
  let tokens = getBurst
  let getsInFlight = 0
  let last = Date.now()
  let modelInFlight = false
  const modelStarts: number[] = []
  const cache = new Map<string, { expires: number; result: Promise<PackPageApiResponse> }>()

  const fetchJSON = async (method: string, path: string, fields: Route["response"], requestSignal: AbortSignal, body?: string): Promise<PackPageApiResponse> => {
    let response: Response
    try {
      response = await client.fetch(method, path, {
        expectOk: false, refreshOn401: false, redirect: "error", signal: requestSignal,
        ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } }),
      })
    } catch {
      // Browser and fetch adapter errors can contain the resolved backend URL.
      throw new Error("暂时无法连接服务，请稍后再试")
    }
    const data = await readJSON(response, requestSignal).catch(error => {
      if (requestSignal.aborted) throw new Error("暂时无法连接服务，请稍后再试")
      throw error
    })
    if (!response.ok) return { status: response.status, data }
    return { status: response.status, data: fields ? projectResponse(data, fields) : null }
  }

  const takeOrdinaryToken = () => {
    const now = Date.now()
    tokens = Math.min(getBurst, tokens + Math.max(0, now - last) * 5 / 1000)
    last = now
    if (tokens < 1 || getsInFlight >= getBurst) throw busy()
    tokens--
  }
  async function httpFetch(pack: string, input: Record<string, unknown>): Promise<unknown> {
    if (!permissions.some(({ name }) => name === "http")) throw packPermissionError("http")
    const body = JSON.stringify(input)
    if (new TextEncoder().encode(body).length > maxRequestBytes) throw new Error("请求内容过大")
    takeOrdinaryToken()
    getsInFlight++
    try {
      const response = await client.fetch("POST", `/api/packs/${encodeURIComponent(pack)}/http`, {
        body, headers: { "Content-Type": "application/json" }, signal, expectOk: false, refreshOn401: false,
      })
      // The proxy wraps a bounded upstream response in JSON, which can expand
      // text escaping. The server owns the external response byte limit.
      const result: unknown = await response.json()
      signal.throwIfAborted()
      if (!response.ok) {
        const detail = result && typeof result === "object" ? (result as Record<string, unknown>).detail : undefined
        throw new Error(typeof detail === "string" ? detail : "外部请求失败")
      }
      return result
    } finally { getsInFlight-- }
  }

  async function request(input: Record<string, unknown>): Promise<PackPageApiResponse> {
    const { method, path } = input
    if (!validatePath(path)) throw new Error("接口路径无效")
    const match = (route: Route) => route.method === method && matches(route.pattern, path)
    const allowed = (permission: PackPermission) => permission.routes.some(match)
    const permission = permissions.find(allowed)
    if (!permission) {
      const known = catalog.find(allowed) ?? catalog.find((group) => group.routes.some((route) => matches(route.pattern, path)))
      throw packPermissionError(known?.name)
    }
    if (method !== "GET" && !(method === "POST" && permission.name === "llm")) throw packPermissionError()
    const route = permission.routes.find(match)
    const query = queryParams(input.query, route?.query)
    const endpoint = query.size ? `${path}?${query}` : path
    if (signal.aborted) throw new Error("暂时无法连接服务，请稍后再试")
    const now = Date.now()
    if (method === "POST") {
      while (modelStarts.length && now - modelStarts[0] >= 60_000) modelStarts.shift()
      if (modelInFlight || modelStarts.length >= 10) throw busy()
      const data = input.body
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("模型请求无效")
      const { model, messages, temperature, max_tokens } = data as Record<string, unknown>
      const body = JSON.stringify({ model, messages, temperature, max_tokens, stream: false })
      if (new TextEncoder().encode(body).length > maxRequestBytes) throw new Error("请求内容过大")
      modelStarts.push(now)
      modelInFlight = true
      try {
        return await fetchJSON(method, endpoint, route?.response, signal, body)
      } finally {
        modelInFlight = false
      }
    }
    const target = permission.name === "me.read" ? `${path}?miniapp=1` : endpoint
    for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key)
    const existing = cache.get(target)
    if (existing) return existing.result

    takeOrdinaryToken()
    getsInFlight++

    const timeout = new AbortController()
    const requestSignal = AbortSignal.any([signal, timeout.signal])
    const timer = setTimeout(() => timeout.abort(), getTimeoutMs)
    const result = fetchJSON(method, target, route?.response, requestSignal).finally(() => {
      clearTimeout(timer)
      getsInFlight--
    })
    const entry = { expires: Number.POSITIVE_INFINITY, result }
    cache.set(target, entry)
    const evict = () => { if (cache.get(target) === entry) cache.delete(target) }
    void result.then(({ status }) => {
      if (status >= 400) evict()
      else entry.expires = Date.now() + cacheMs
    }, evict)
    return result
  }

  async function complete(input: Record<string, unknown>): Promise<unknown> {
    const route = permissions.find((permission) => permission.name === "llm")?.routes[0]
    if (!route) throw packPermissionError("llm")
    const { status, data } = await request({ method: route.method, path: route.pattern, body: input })
    if (status >= 200 && status < 300) return data
    const detail = data && typeof data === "object" ? (data as Record<string, unknown>).detail : undefined
    throw new Error(typeof detail === "string" ? detail : `模型请求失败（HTTP ${status}）`)
  }

  return { request, complete, httpFetch }
}
