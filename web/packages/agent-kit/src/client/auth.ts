import type { BladeClient } from "./blade-client"
import {
  BladeConnectionError,
  type BladeAuthenticatedUser,
  type BladeAuthStorage,
  type BladeConnectionSnapshot,
  type BladePopupOptions,
  type BladeServiceInfo,
  type BladeStoredAuth,
  createLocalAuthStorage,
  createMemoryAuthStorage,
} from "./connection"
import { BladeApiError } from "./rest"

export interface AuthOptions {
  token?: string | (() => string | null | undefined)
}

export function buildAuthHeaders(options: AuthOptions): Record<string, string> {
  const token = resolveAuthToken(options)
  if (!token) {
    return {}
  }
  return {
    Authorization: `Bearer ${token}`,
  }
}

export function buildSocketAuth(options: AuthOptions): { token: string } | undefined {
  const token = resolveAuthToken(options)
  return token ? { token } : undefined
}

export function resolveAuthToken(options: AuthOptions): string | null {
  const token = typeof options.token === "function" ? options.token() : options.token
  return token ? token : null
}

export interface UserInfo extends BladeAuthenticatedUser {
  token: string
  auth_type: "casdoor" | "api_key"
  is_admin?: boolean
}

export interface ProvidersResponse {
  providers: Array<{
    name: string
    authorize_url: string
  }>
  password_enabled: boolean
}

interface SdkTokenResponse {
  access_token: string
  token_type: "Bearer"
  user: BladeAuthenticatedUser
}

interface SdkAuthMessage {
  type: "blade-agent:sdk-auth"
  version: 1
  status: "success" | "denied" | "error"
  state: string
  code?: string
  error?: string
}

const DEFAULT_POPUP_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_WINDOW_FEATURES = "popup=yes,width=560,height=720,resizable=yes,scrollbars=yes"
const HEALTH_TIMEOUT_MS = 5_000

export class AuthResource {
  private readonly listeners = new Set<() => void>()
  private readonly memoryStorage = createMemoryAuthStorage()
  private storage: BladeAuthStorage
  private persistent: boolean
  private restorePromise: Promise<BladeConnectionSnapshot> | null = null
  private baseUrlGeneration = 0
  private pendingConnection: Promise<BladeAuthenticatedUser> | null = null
  private activePopup: Window | null = null
  private cancelPending: ((error: BladeConnectionError) => void) | null = null
  private snapshot: BladeConnectionSnapshot

  constructor(private client: BladeClient) {
    const configured = client.options.authStorage
    if (configured === false) {
      this.storage = this.memoryStorage
      this.persistent = false
    } else if (configured) {
      this.storage = configured
      this.persistent = true
    } else if (typeof window === "undefined") {
      this.storage = this.memoryStorage
      this.persistent = false
    } else {
      this.storage = createLocalAuthStorage()
      this.persistent = true
    }
    this.snapshot = {
      status: "signed_out",
      baseUrl: client.baseUrl,
      user: null,
      error: null,
      persistent: this.persistent,
      managedBySdk: client.options.token === undefined,
    }
  }

  getProviders(): Promise<ProvidersResponse> {
    return this.client.json("GET", "/api/auth/providers")
  }

  getMe(): Promise<UserInfo> {
    return this.client.json("GET", "/api/auth/me")
  }

  logout(): Promise<{ logout_url: string }> {
    return this.client.json("POST", "/api/auth/logout")
  }

  getConnectionSnapshot(): BladeConnectionSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async probe(): Promise<BladeServiceInfo> {
    this.assertNoMixedContent()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
    let response: Response
    try {
      response = await (this.client.options.fetchImpl ?? fetch)(this.url("/api/health"), {
        method: "GET",
        credentials: "omit",
        signal: controller.signal,
      })
    } catch (error) {
      throw new BladeConnectionError(
        "service_unreachable",
        "无法连接到 Blade Agent，请确认服务地址和网络状态。",
        { cause: error },
      )
    } finally {
      clearTimeout(timeout)
    }
    if (!response.ok) {
      throw new BladeConnectionError(
        "service_unreachable",
        `Blade Agent 服务返回了 ${response.status}。`,
      )
    }
    let data: Partial<BladeServiceInfo>
    try {
      data = (await response.json()) as Partial<BladeServiceInfo>
    } catch (error) {
      throw new BladeConnectionError("not_blade_agent", "该地址不是 Blade Agent 服务。", {
        cause: error,
      })
    }
    if (data.service !== "blade-agent") {
      throw new BladeConnectionError("not_blade_agent", "该地址不是 Blade Agent 服务。")
    }
    if (data.sdk_auth_version !== "1") {
      throw new BladeConnectionError(
        "incompatible_server",
        "Blade Agent 版本过低，请升级服务后重试。",
      )
    }
    return data as BladeServiceInfo
  }

  restore(): Promise<BladeConnectionSnapshot> {
    if (this.restorePromise) return this.restorePromise
    if (this.pendingConnection) {
      return this.pendingConnection.then(
        () => this.snapshot,
        () => this.snapshot,
      )
    }
    const promise = this.runRestore().finally(() => {
      if (this.restorePromise === promise) this.restorePromise = null
    })
    this.restorePromise = promise
    return promise
  }

  private async runRestore(): Promise<BladeConnectionSnapshot> {
    const generation = this.baseUrlGeneration
    this.update({ status: "checking_service", user: null, error: null })
    try {
      await this.probe()
      if (generation !== this.baseUrlGeneration) return this.snapshot
      if (this.client.options.token !== undefined) {
        try {
          const user = await this.getMe()
          if (generation !== this.baseUrlGeneration) return this.snapshot
          this.update({ status: "connected", user, error: null })
          return this.snapshot
        } catch (error) {
          if (error instanceof BladeApiError && error.status === 401) {
            this.update({
              status: "expired",
              user: null,
              error: new BladeConnectionError(
                "invalid_credentials",
                "接入方配置的 Token 已失效，请更新 Token 后重新检测。",
              ),
            })
            return this.snapshot
          }
          throw error
        }
      }

      const stored = await this.storageGet()
      if (generation !== this.baseUrlGeneration) return this.snapshot
      if (!stored) {
        this.client._setManagedToken(null)
        this.update({ status: "signed_out", user: null, error: null })
        return this.snapshot
      }
      this.client._setManagedToken(stored.accessToken)
      try {
        const user = await this.getMe()
        if (generation !== this.baseUrlGeneration) return this.snapshot
        this.client._reconnectSocketWithCurrentAuth()
        this.update({ status: "connected", user, error: null })
        return this.snapshot
      } catch (error) {
        if (error instanceof BladeApiError && error.status === 401) {
          if (generation !== this.baseUrlGeneration) return this.snapshot
          await this.clearManagedAuth()
          if (generation !== this.baseUrlGeneration) return this.snapshot
          this.update({ status: "expired", user: null, error: null })
          return this.snapshot
        }
        throw error
      }
    } catch (error) {
      const connectionError = this.toConnectionError(error, "service_unreachable")
      this.update({
        status:
          connectionError.code === "invalid_url" || connectionError.code === "mixed_content"
            ? "configuration_error"
            : "service_unavailable",
        user: null,
        error: connectionError,
      })
      return this.snapshot
    }
  }

  retry(): Promise<BladeConnectionSnapshot> {
    return this.restore()
  }

  connectWithPopup(options: BladePopupOptions = {}): Promise<BladeAuthenticatedUser> {
    if (this.pendingConnection) return this.pendingConnection
    const promise = this.runPopupFlow(options).finally(() => {
      if (this.pendingConnection === promise) this.pendingConnection = null
      this.cancelPending = null
      this.activePopup = null
    })
    this.pendingConnection = promise
    return promise
  }

  async disconnect(): Promise<void> {
    if (this.client.options.token !== undefined) {
      throw new BladeConnectionError(
        "token_exchange_failed",
        "当前 Token 由接入方管理，请由接入方完成断开操作。",
      )
    }
    const generation = this.baseUrlGeneration
    await this.clearManagedAuth()
    if (generation !== this.baseUrlGeneration) return
    this.client._disconnectSocket()
    this.update({ status: "signed_out", user: null, error: null })
  }

  async _handleUnauthorized(): Promise<void> {
    if (this.client.options.token !== undefined) return
    const generation = this.baseUrlGeneration
    await this.clearManagedAuth()
    if (generation !== this.baseUrlGeneration) return
    this.client._disconnectSocket()
    this.update({ status: "expired", user: null, error: null })
  }

  async _handleBaseUrlChange(): Promise<void> {
    this.baseUrlGeneration += 1
    const previousRestore = this.restorePromise
    const previousConnection = this.pendingConnection
    this.cancelPending?.(
      new BladeConnectionError("invalid_url", "服务地址已改变，本次授权已取消。"),
    )
    this.activePopup?.close()
    this.client._setManagedToken(null)
    this.update({
      status: "checking_service",
      baseUrl: this.client.baseUrl,
      user: null,
      error: null,
    })
    if (previousConnection) {
      try {
        await previousConnection
      } catch {
        // 地址切换主动取消旧授权，等待清理完成即可。
      }
    }
    if (previousRestore) await previousRestore
    await this.restore()
  }

  private async runPopupFlow(options: BladePopupOptions): Promise<BladeAuthenticatedUser> {
    if (this.client.options.token !== undefined) {
      throw new BladeConnectionError(
        "token_exchange_failed",
        "已经配置显式 Token，无需再次授权。",
      )
    }
    const generation = this.baseUrlGeneration
    if (typeof window === "undefined" || !window.location) {
      throw new BladeConnectionError("invalid_url", "弹窗授权只能在浏览器页面中使用。")
    }
    try {
      const popup = window.open(
        "",
        "blade-agent-sdk-authorization",
        options.windowFeatures ?? DEFAULT_WINDOW_FEATURES,
      )
      if (!popup) {
        throw new BladeConnectionError(
          "popup_blocked",
          "浏览器阻止了授权窗口，请允许弹窗后重试。",
        )
      }
      this.activePopup = popup
      if (this.restorePromise) {
        await this.restorePromise
        this.assertGeneration(generation)
        if (this.snapshot.status === "connected" && this.snapshot.user) {
          return this.snapshot.user
        }
      }
      this.update({ status: "checking_service", user: null, error: null })
      await this.probe()
      if (generation !== this.baseUrlGeneration) {
        throw new BladeConnectionError("invalid_url", "服务地址已改变，本次授权已取消。")
      }
      const state = createAuthorizationState()
      const clientOrigin = normalizeBrowserOrigin(window.location.origin)
      const authorizeUrl = new URL(this.url("/api/auth/sdk/authorize"))
      authorizeUrl.searchParams.set("client_origin", clientOrigin)
      authorizeUrl.searchParams.set("state", state)
      popup.location.href = authorizeUrl.toString()
      this.update({ status: "waiting_for_authorization", user: null, error: null })
      const message = await this.waitForPopup(
        popup,
        state,
        options.timeoutMs ?? DEFAULT_POPUP_TIMEOUT_MS,
      )
      this.assertGeneration(generation)
      if (message.status === "denied") {
        throw new BladeConnectionError("authorization_denied", "你已取消连接。")
      }
      if (message.status === "error") {
        if (message.error === "authentication_expired") {
          throw new BladeConnectionError(
            "authorization_expired",
            "Blade Agent 登录状态已失效，请重新连接。",
          )
        }
        throw new BladeConnectionError(
          "token_exchange_failed",
          "Blade Agent 暂时无法创建连接凭据，请稍后重试。",
        )
      }
      if (!message.code) {
        throw new BladeConnectionError(
          "token_exchange_failed",
          "授权结果不完整，请重新连接。",
        )
      }

      this.update({ status: "connecting", user: null, error: null })
      const issued = await this.client.jsonFromInit<SdkTokenResponse>("/api/auth/sdk/token", {
        method: "POST",
        credentials: "omit",
        body: JSON.stringify({
          code: message.code,
          state,
          client_origin: clientOrigin,
        }),
      })
      this.assertGeneration(generation)
      if (!issued.access_token || !issued.user?.id) {
        throw new BladeConnectionError(
          "token_exchange_failed",
          "Blade Agent 未返回有效的连接凭据。",
        )
      }
      this.client._setManagedToken(issued.access_token)
      const verified = await this.getMe()
      this.assertGeneration(generation)
      if (verified.id !== issued.user.id) {
        throw new BladeConnectionError("origin_mismatch", "授权账号校验失败，请重新连接。")
      }
      const user: BladeAuthenticatedUser = {
        id: verified.id,
        username: verified.username,
        display_name: verified.display_name,
        avatar_url: verified.avatar_url,
      }
      await this.storageSet({
        accessToken: issued.access_token,
        user,
        savedAt: new Date().toISOString(),
      })
      this.assertGeneration(generation)
      this.update({ status: "connected", user, error: null })
      this.client._reconnectSocketWithCurrentAuth()
      return user
    } catch (error) {
      if (generation === this.baseUrlGeneration) await this.clearManagedAuth()
      const connectionError = this.toConnectionError(error, "token_exchange_failed")
      if (generation === this.baseUrlGeneration) {
        this.update({
          status:
            connectionError.code === "authorization_denied" ||
            connectionError.code === "popup_closed"
              ? "signed_out"
              : connectionError.code === "mixed_content" || connectionError.code === "invalid_url"
                ? "configuration_error"
                : "service_unavailable",
          user: null,
          error: connectionError,
        })
      }
      throw connectionError
    } finally {
      this.activePopup?.close()
    }
  }

  private waitForPopup(popup: Window, state: string, timeoutMs: number): Promise<SdkAuthMessage> {
    const expectedOrigin = new URL(this.client.baseUrl).origin
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (error?: BladeConnectionError, message?: SdkAuthMessage) => {
        if (settled) return
        settled = true
        window.removeEventListener("message", onMessage)
        clearInterval(closedTimer)
        clearTimeout(expiryTimer)
        this.cancelPending = null
        if (error) reject(error)
        else if (message) resolve(message)
      }
      const onMessage = (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<SdkAuthMessage> | null
        if (event.source !== popup || data?.type !== "blade-agent:sdk-auth") return
        if (event.origin !== expectedOrigin || data.version !== 1 || data.state !== state) {
          finish(
            new BladeConnectionError(
              "origin_mismatch",
              "授权结果来源校验失败，请关闭窗口后重新连接。",
            ),
          )
          return
        }
        if (data.status !== "success" && data.status !== "denied" && data.status !== "error") {
          return
        }
        finish(undefined, data as SdkAuthMessage)
      }
      window.addEventListener("message", onMessage)
      const closedTimer = window.setInterval(() => {
        if (popup.closed) {
          finish(new BladeConnectionError("popup_closed", "授权窗口已关闭。"))
        }
      }, 250)
      const expiryTimer = window.setTimeout(() => {
        finish(
          new BladeConnectionError(
            "authorization_expired",
            "授权等待时间已结束，请重新连接。",
          ),
        )
      }, timeoutMs)
      this.cancelPending = (error) => finish(error)
    })
  }

  private assertNoMixedContent(): void {
    if (
      typeof window !== "undefined" &&
      window.location.protocol === "https:" &&
      new URL(this.client.baseUrl).protocol === "http:"
    ) {
      throw new BladeConnectionError(
        "mixed_content",
        "当前页面使用 HTTPS，Blade Agent 也需要使用 HTTPS 地址或通过反向代理访问。",
      )
    }
  }

  private assertGeneration(generation: number): void {
    if (generation !== this.baseUrlGeneration) {
      throw new BladeConnectionError("invalid_url", "服务地址已改变，本次授权已取消。")
    }
  }

  private url(path: string): string {
    const base = this.client.baseUrl.endsWith("/")
      ? this.client.baseUrl
      : `${this.client.baseUrl}/`
    return new URL(path.replace(/^\//, ""), base).toString()
  }

  private storageKey(): string {
    return `blade-agent:auth:v1:${encodeURIComponent(this.client.baseUrl)}`
  }

  private async storageGet(): Promise<BladeStoredAuth | null> {
    try {
      return await this.storage.get(this.storageKey())
    } catch {
      this.useMemoryStorage()
      return null
    }
  }

  private async storageSet(value: BladeStoredAuth): Promise<void> {
    const generation = this.baseUrlGeneration
    const key = this.storageKey()
    try {
      await this.storage.set(key, value)
    } catch {
      this.assertGeneration(generation)
      this.useMemoryStorage()
      await this.storage.set(key, value)
    }
  }

  private async clearManagedAuth(): Promise<void> {
    const generation = this.baseUrlGeneration
    const key = this.storageKey()
    this.client._setManagedToken(null)
    try {
      await this.storage.remove(key)
    } catch {
      if (generation !== this.baseUrlGeneration) return
      this.useMemoryStorage()
      await this.storage.remove(key)
    }
  }

  private useMemoryStorage(): void {
    this.storage = this.memoryStorage
    this.persistent = false
    this.snapshot = { ...this.snapshot, persistent: false }
  }

  private update(next: Partial<BladeConnectionSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...next,
      baseUrl: next.baseUrl ?? this.client.baseUrl,
      persistent: this.persistent,
      managedBySdk: this.client.options.token === undefined,
    }
    for (const listener of this.listeners) listener()
  }

  private toConnectionError(
    error: unknown,
    fallback: "service_unreachable" | "token_exchange_failed",
  ): BladeConnectionError {
    if (error instanceof BladeConnectionError) return error
    return new BladeConnectionError(
      fallback,
      fallback === "service_unreachable"
        ? "无法连接到 Blade Agent，请检查服务地址后重试。"
        : "连接没有完成，请重新授权。",
      { cause: error },
    )
  }
}

function normalizeBrowserOrigin(value: string): string {
  const url = new URL(value)
  if (!/^https?:$/.test(url.protocol) || url.origin === "null") {
    throw new BladeConnectionError("invalid_url", "当前页面必须通过 HTTP 或 HTTPS 打开。")
  }
  return url.origin
}

function createAuthorizationState(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")
}
