import { useAuthStore } from "../stores/auth-store"
import {
  type ClientAuthConfig,
  hasClientAuthOverride,
  resolveAccessToken,
  setClientAuthOverride,
} from "./auth-resolve"

function clientAuthOverrideActive(): boolean {
  return hasClientAuthOverride()
}

export type { ClientAuthConfig } from "./auth-resolve"

let baseUrl = ""

export function setBaseUrl(nextBaseUrl: string) {
  baseUrl = nextBaseUrl.trim().replace(/\/$/, "")
}

/**
 * @param options.auth 传入时覆盖全局 `useAuthStore` 的 Bearer；省略或 `undefined` 时恢复 store。
 */
export function configureClient(options: { baseUrl: string; auth?: ClientAuthConfig }) {
  setBaseUrl(options.baseUrl)
  if (options.auth !== undefined) {
    setClientAuthOverride(options.auth)
  } else {
    setClientAuthOverride(null)
  }
}

export function getBaseUrl(): string {
  return baseUrl
}

/**
 * Build a full API URL with the auth token as a query parameter.
 * Used for binary file URLs that are loaded via `<img src>`, `<iframe src>`,
 * or `fetch()` where custom Authorization headers cannot be attached.
 */
export function getAuthedUrl(path: string): string {
  const token = resolveAccessToken()
  const url = `${baseUrl}${path}`
  return token ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : url
}

// SDK 0.4.4+：access JWT 过期时 POST 这里换新 access + refresh cookie。
// SDK BladeAuth.router 在 server 侧挂在 /api/auth 前缀下。
const REFRESH_PATH = "/api/auth/refresh"

// 多个并发 401 同时进来时共享一次 refresh：第一个发起，其它都 await 同一个 promise，
// 避免一窝蜂打 /refresh 的同时也避免 store 状态在中途被多次清。
let inflightRefresh: Promise<boolean> | null = null

async function tryRefresh(): Promise<boolean> {
  if (inflightRefresh) {
    return inflightRefresh
  }
  inflightRefresh = (async () => {
    try {
      const res = await fetch(`${baseUrl}${REFRESH_PATH}`, {
        method: "POST",
        credentials: "include",
      })
      if (!res.ok) {
        return false
      }
      // refresh 成功 → cookie 已新。SDK 在 deps 里 Bearer 优先于 cookie，
      // 老的 persisted token 现在是 stale 的；清掉它强制后续请求走 cookie。
      // socketAuthToken 不动 —— socket 重连会自己 hydrate；但下面 reconnect
      // 也帮一把。
      useAuthStore.setState({ token: null })
      return true
    } catch {
      return false
    } finally {
      inflightRefresh = null
    }
  })()
  return inflightRefresh
}

async function performJsonFetch<T>(path: string, init: RequestInit | undefined, isRetry: boolean): Promise<T> {
  const token = resolveAccessToken()
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((init?.headers as Record<string, string>) ?? {}),
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    credentials: init?.credentials ?? "include",
    headers,
  })
  if (res.status === 401 && !isRetry && path !== REFRESH_PATH && !clientAuthOverrideActive()) {
    const ok = await tryRefresh()
    if (ok) {
      return performJsonFetch<T>(path, init, true)
    }
  }
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      const errorData = JSON.parse(body)
      detail = errorData.detail
    } catch {
      // Not JSON
    }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  // 204 No Content (e.g. DELETE) — 没有 body，调 res.json() 会抛 SyntaxError
  if (res.status === 204) {
    return undefined as T
  }
  return res.json()
}

async function performResponseFetch(
  path: string,
  init: RequestInit | undefined,
  isRetry: boolean,
): Promise<Response> {
  const token = resolveAccessToken()
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) ?? {}),
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    credentials: init?.credentials ?? "include",
    headers,
  })
  if (res.status === 401 && !isRetry && path !== REFRESH_PATH && !clientAuthOverrideActive()) {
    const ok = await tryRefresh()
    if (ok) {
      return performResponseFetch(path, init, true)
    }
  }
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`API ${res.status}: ${body}`)
  }
  return res
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return performJsonFetch<T>(path, init, false)
}

export async function apiFetchText(path: string, init?: RequestInit): Promise<string> {
  const res = await performResponseFetch(path, init, false)
  return res.text()
}

/**
 * 返回原始 Response，调用方可在读取 body 前先检查 Content-Type。
 * 用于预览这类场景：必须先判断是文本还是二进制，避免把视频等大二进制
 * 文件整体读进内存而卡死页面。
 */
export async function apiFetchResponse(path: string, init?: RequestInit): Promise<Response> {
  return performResponseFetch(path, init, false)
}
