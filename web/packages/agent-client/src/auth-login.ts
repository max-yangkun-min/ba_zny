import type { BladeClient } from "./blade-client"

/**
 * 弹窗授权登录，与 Chrome 扩展共用同一套后端授权内核（见 server/routes/sdk_auth.py）：
 *
 * 1. 弹窗打开 `GET /api/auth/sdk/authorize?client_origin=<本页 origin>&state=<随机值>`
 * 2. 用户点击「许可授权」→ 回调页把 `{ type: "blade-agent:sdk-auth", state, code }`
 *    postMessage 定向发回本页（code 一次性、5 分钟有效）
 * 3. SDK 用 `POST /api/auth/sdk/token`（code + state + client_origin）换取 PAT，
 *    存储并热挂载（REST 与 Socket.IO 同时生效）
 */

export interface LoginOptions {
  /** 弹窗尺寸，默认 480x640。 */
  width?: number
  height?: number
  /** 超时毫秒数，默认 5 分钟（与后端授权码有效期一致）。 */
  timeoutMs?: number
}

export interface LoginResult {
  token: string
  user?: { id?: string; username?: string; display_name?: string }
}

/** 回调页 postMessage 的消息契约（对齐后端 _completion_page）。 */
interface AuthCallbackMessage {
  type: "blade-agent:sdk-auth"
  version: number
  status: "success" | "denied" | "error"
  state: string
  code?: string
  error?: string
}

function isAuthCallbackMessage(value: unknown): value is AuthCallbackMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).type === "blade-agent:sdk-auth"
  )
}

/** 后端下发的是错误码，直接抛给用户看不懂；这里翻成能照着做的话。 */
const AUTH_ERROR_HINTS: Record<string, string> = {
  pat_unavailable: "没能为你准备访问凭据。请退出后重新登录 Blade 再试一次；若仍然失败，请联系管理员。",
}

function randomState(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

export type TokenStorageMode = "local" | "memory"

const storageKeyFor = (baseUrl: string) => `blade-sdk-token:${baseUrl}`

export function readStoredToken(baseUrl: string): string | null {
  if (typeof localStorage === "undefined") return null
  try {
    return localStorage.getItem(storageKeyFor(baseUrl))
  } catch {
    return null
  }
}

export function writeStoredToken(baseUrl: string, token: string | null, mode: TokenStorageMode): void {
  if (mode !== "local" || typeof localStorage === "undefined") return
  try {
    if (token) {
      localStorage.setItem(storageKeyFor(baseUrl), token)
    } else {
      localStorage.removeItem(storageKeyFor(baseUrl))
    }
  } catch {
    // 隐私模式等场景写入失败时静默降级为内存态
  }
}

export async function loginWithPopup(
  client: BladeClient,
  options: LoginOptions = {},
): Promise<LoginResult> {
  if (typeof window === "undefined") {
    throw new Error("client.auth.login() 只能在浏览器中调用；Node.js 场景请直接传入 token。")
  }
  // file:// 打开的本地 HTML（智能体生成的交付物被双击打开）没有可声明的
  // origin，按 opaque（"null"）走：授权页会向用户展示「本地文件页面」，
  // 回传的一次性 code 由 "*" 投递给本窗口，state 校验不变。
  const rawOrigin = window.location.origin
  const clientOrigin = /^https?:\/\//.test(rawOrigin) ? rawOrigin : "null"

  const width = options.width ?? 480
  const height = options.height ?? 640
  const left = Math.max(0, (window.screen.width - width) / 2)
  const top = Math.max(0, (window.screen.height - height) / 2)
  const state = randomState()
  const authorizeUrl = new URL(
    "/api/auth/sdk/authorize",
    client.options.baseUrl || window.location.origin,
  )
  authorizeUrl.searchParams.set("client_origin", clientOrigin)
  authorizeUrl.searchParams.set("state", state)

  const popup = window.open(
    "about:blank",
    `blade-sdk-login-${state}`,
    `popup=yes,width=${width},height=${height},left=${left},top=${top}`,
  )
  if (!popup) {
    throw new Error("登录弹窗被浏览器拦截了。请允许本站打开弹窗后重试。")
  }

  const expectedOrigin = new URL(client.options.baseUrl || window.location.origin).origin

  return new Promise<LoginResult>((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000
    let settled = false
    let closeTimer: ReturnType<typeof globalThis.setTimeout> | undefined

    // 收到合法回调之后弹窗是由回调页和 SDK 自己关掉的，不能再当成「用户放弃」，
    // 否则换取令牌的请求稍慢一点就会被误判成失败。
    const stopCloseWatch = () => {
      globalThis.clearInterval(closeWatcher)
      if (closeTimer !== undefined) globalThis.clearTimeout(closeTimer)
    }

    const cleanup = () => {
      window.removeEventListener("message", onMessage)
      stopCloseWatch()
      globalThis.clearTimeout(timeoutHandle)
    }
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }

    const onMessage = (event: MessageEvent) => {
      // 回调页部署在后端域名下，只信任来自后端 origin、且 state 匹配的消息
      if (event.origin !== expectedOrigin) return
      if (event.source !== popup) return
      if (!isAuthCallbackMessage(event.data)) return
      if (event.data.state !== state) return
      const message = event.data
      stopCloseWatch()
      // 失败时不要关窗：授权页在那一屏上写了失败原因和下一步怎么做，关掉之后
      // 用户手里只剩一个错误码。成功和取消照旧关掉。
      const closePopup = () => {
        try {
          popup.close()
        } catch {
          // 跨域限制下 close 可能失败，忽略
        }
      }
      if (message.status === "denied") {
        closePopup()
        settle(() => reject(new Error("你取消了授权，未完成登录。")))
        return
      }
      if (message.status !== "success" || !message.code) {
        settle(() => reject(new Error(AUTH_ERROR_HINTS[message.error ?? ""] ?? message.error ?? "登录失败，未取得授权码。")))
        return
      }
      closePopup()
      // code 一次性、5 分钟有效；连同 state 与 client_origin 一起换取 PAT
      client
        .json<{
          access_token: string
          user?: LoginResult["user"]
        }>("POST", "/api/auth/sdk/token", {
          code: message.code,
          state,
          client_origin: clientOrigin,
        })
        .then((response) => {
          settle(() => resolve({ token: response.access_token, user: response.user }))
        })
        .catch((error) => {
          settle(() =>
            reject(error instanceof Error ? error : new Error("授权码换取令牌失败，请重试。")),
          )
        })
    }

    const closeWatcher = globalThis.setInterval(() => {
      if (!popup.closed || settled || closeTimer !== undefined) return
      // 回调消息可能仍在路上，稍等一拍再判定为用户关窗
      closeTimer = globalThis.setTimeout(() => {
        settle(() => reject(new Error("登录窗口已关闭，未完成授权。")))
      }, 400)
    }, 500)

    const timeoutHandle = globalThis.setTimeout(() => {
      settle(() => reject(new Error("登录超时，请重试。")))
    }, timeoutMs)

    window.addEventListener("message", onMessage)
    // 先装监听器再导航，避免本地/沙盒自动授权过快返回时丢失回调消息。
    popup.location.replace(authorizeUrl.toString())
  })
}
