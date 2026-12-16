import { ActionOriginsResource } from "./resources/action-origins"
import type { ApplicationUserTransport } from "./application-client"
import { SandboxResource } from "./resources/sandbox"
import { ToolProvider, type ToolProviderOptions } from "./tool-provider"
import { SDK_NAME, SDK_VERSION } from "./version"
import {
  loginWithPopup,
  readStoredToken,
  writeStoredToken,
  type LoginOptions,
  type LoginResult,
  type TokenStorageMode,
} from "./auth-login"
import {
  BladeApiError,
  type BladeFetchInit,
  type HttpMethod,
  buildBackendUrl,
  decorateAuthError,
  extractErrorDetail,
} from "./rest"
import { ProfileResource, PacksResource, StylesResource } from "./resources/profile"
import { UnitMiniappsResource, UnitStylesResource, UnitResource } from "./resources/unit"
import { BrowserSession, type BrowserSessionOptions } from "./browser-session"
import { AuthResource } from "./resources/auth"
import { HeadlessResource } from "./resources/headless"
import { ComputersResource } from "./resources/computers"
import { PhonesResource } from "./resources/phones"
import { LlmResource } from "./resources/llm"
import { CapabilitiesResource } from "./resources/capabilities"
import { ModelsResource } from "./resources/models"
import { SessionsResource } from "./resources/sessions"
import { PluginsResource } from "./resources/plugins"
import { ConnectorsResource } from "./resources/connectors"
import { FeishuBotsResource } from "./resources/feishu-bots"
import { ChatGroupsResource } from "./resources/chat-groups"
import { SiteVisitsResource } from "./resources/site-visits"
import { SessionHub } from "./session/hub"
import { createSocket, type TypedSocket } from "./socket"

export interface BladeClientOptions {
  /** 后端地址，如 "https://blade.example.com"。浏览器里传空字符串则使用当前域名。 */
  baseUrl: string
  /**
   * 访问令牌（PAT）。不传时按 cookie 会话模式工作；
   * 浏览器场景也可以不传，改用 client.auth.login() 弹窗登录。
   */
  token?: string | (() => string | null | undefined)
  /** 只访问此匿名会话；UUID 链接本身是访问凭证，不使用账号令牌。 */
  anonymousSessionId?: string
  /**
   * Socket.IO 专用令牌。第一方应用可在 REST 继续使用 cookie 刷新的同时，
   * 把 cookie 换得的短期令牌只用于实时连接；不传时复用 token。
   */
  socketToken?: string | (() => string | null | undefined)
  /** login() 取得的令牌存放位置，默认 "local"（localStorage，刷新页面不掉登录）。 */
  tokenStorage?: TokenStorageMode
  /** Host-owned command transport; event subscriptions stay on the normal socket. */
  commandTransport?: (event: string, payload: Record<string, unknown>, send: () => Promise<Record<string, unknown>>, scope?: { anonymousSessionId: string }) => Promise<Record<string, unknown>>
  /** Backend shared application transport, installed by BladeApplicationClient. */
  applicationTransport?: ApplicationUserTransport
  fetchImpl?: typeof fetch
  browserSession?: BrowserSessionOptions
  onRefreshSuccess?: () => void | Promise<void>
}

const REFRESH_PATH = "/api/auth/refresh"

export class BladeClient {
  private readonly anonymousClients = new Map<string, BladeClient>()
  private readonly toolProviders = new Set<ToolProvider>()
  private readonly browserSession?: BrowserSession
  private refreshPromise: Promise<number> | null = null
  private cookieLogoutPending = 0
  private socketInstance: TypedSocket | null = null
  private readonly socketReplacementListeners = new Set<() => void>()
  private runtimeToken: string | null | undefined = undefined
  readonly options: BladeClientOptions
  readonly styles: StylesResource
  readonly admin: { readonly unit: UnitResource; readonly styles: UnitStylesResource; readonly miniapps: UnitMiniappsResource }
  readonly profile: ProfileResource
  readonly packs: PacksResource
  readonly sandbox: SandboxResource
  readonly auth: AuthResource
  readonly headless: HeadlessResource
  readonly computers: ComputersResource
  /** 用户接进来的手机：账号级清单、会话启用、画面信令。 */
  readonly phones: PhonesResource
  readonly llm: LlmResource
  readonly capabilities: CapabilitiesResource
  readonly models: ModelsResource
  readonly sessions: SessionsResource
  /** 按用户读取的插件目录与图标；没有会话时也能用。 */
  readonly plugins: PluginsResource
  readonly actionOrigins: ActionOriginsResource
  readonly connectors: ConnectorsResource
  readonly feishuBots: FeishuBotsResource
  readonly chatGroups: ChatGroupsResource
  /**
   * 全站访问统计：匿名读写，不带 bearer 也不触发登录刷新。
   * 只有内置 Web 的同源页面使用，第三方宿主页面不会被自动统计。
   */
  readonly siteVisits: SiteVisitsResource
  /** 实时会话中枢：client.sessions.connect() 内部使用，一般不直接访问。 */
  readonly hub: SessionHub

  constructor(options: BladeClientOptions) {
    if (options.anonymousSessionId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(options.anonymousSessionId)) {
      throw new Error("匿名会话 ID 必须是 UUID v4")
    }
    this.options = {
      ...options,
      baseUrl: normalizeBaseUrl(options.baseUrl),
    }
    if (options.browserSession) {
      this.browserSession = this.createBrowserSession(options.browserSession)
    }
    this.styles = new StylesResource(this)
    this.admin = { unit: new UnitResource(this), styles: new UnitStylesResource(this), miniapps: new UnitMiniappsResource(this) }
    this.profile = new ProfileResource(this)
    this.packs = new PacksResource(this)
    this.sandbox = new SandboxResource(this)
    this.auth = new AuthResource(this)
    this.headless = new HeadlessResource(this)
    this.computers = new ComputersResource(this)
    this.phones = new PhonesResource(this)
    this.llm = new LlmResource(this)
    this.models = new ModelsResource(this)
    this.capabilities = new CapabilitiesResource(this)
    this.sessions = new SessionsResource(this)
    this.plugins = new PluginsResource(this)
    this.actionOrigins = new ActionOriginsResource(this)
    this.connectors = new ConnectorsResource(this)
    this.feishuBots = new FeishuBotsResource(this)
    this.chatGroups = new ChatGroupsResource(this)
    this.siteVisits = new SiteVisitsResource(this)
    this.hub = new SessionHub(this)
    if (this.options.token === undefined && !this.options.anonymousSessionId) {
      this.runtimeToken = readStoredToken(this.options.baseUrl) ?? undefined
    }
  }

  /** Backend application tools, callable over an outbound WebSocket. */
  connectToolProvider(options: ToolProviderOptions): ToolProvider {
    const provider = new ToolProvider(this, options, () => this.toolProviders.delete(provider))
    this.toolProviders.add(provider)
    return provider
  }

  /**
   * 弹窗授权登录：用户在弹出的授权页点击"许可授权"后自动取得 PAT，
   * REST 与 Socket.IO 立即生效。只在浏览器可用。
   */
  async login(options?: LoginOptions): Promise<LoginResult> {
    const result = await loginWithPopup(this, options)
    this.setToken(result.token)
    return result
  }

  /** 退出登录：清除 login() 存储的令牌并断开实时连接。 */
  logoutToken(): void {
    this.setToken(null)
    this.hub.disconnect()
  }

  /** 热挂载访问令牌（null 表示清除）。会重建 Socket.IO 连接以携带新凭证。 */
  setToken(token: string | null): void {
    const previousRestToken = this.token
    const previousToken = this.resolveToken()
    this.runtimeToken = token
    const nextToken = this.resolveToken()
    if (token === null) for (const provider of this.toolProviders) provider.dispose()
    if (previousToken !== nextToken) {
      this.options.applicationTransport?.invalidate()
      for (const provider of this.toolProviders) {
        if (nextToken) provider.reconnect()
        else provider.dispose()
      }
      this.hub.disposeAll()
    }
    writeStoredToken(this.options.baseUrl, token, this.options.tokenStorage ?? "local")
    if (previousRestToken !== this.token) this.plugins.resetCatalog()
    if (this.socketInstance) {
      const wasConnected = this.socketInstance.connected || this.socketInstance.active
      this.socketInstance.disconnect()
      if (wasConnected || token) {
        this.socketInstance.connect()
      }
    }
  }

  /** 当前是否持有访问令牌（不代表令牌一定有效）。 */
  hasToken(): boolean {
    return Boolean(this.resolveRestToken())
  }

  /**
   * 当前访问令牌（PAT），未登录时为 null。
   *
   * SDK 只封装会话相关接口；其余长尾接口对照后端 Swagger（`<baseUrl>/docs`）
   * 用原生 fetch 自行调用，把本令牌填入 Authorization 头即可：
   *
   * ```ts
   * fetch(`${baseUrl}/api/memories/search?q=xxx`, {
   *   headers: { Authorization: `Bearer ${client.token}` },
   * })
   * ```
   *
   * 安全约束：该令牌只应发往 baseUrl 同源接口，不要附加到第三方域名的请求上。
   */
  get token(): string | null {
    return this.resolveRestToken()
  }

  /** 获取只访问指定匿名会话的客户端；创建仍由已认证的原客户端完成。 */
  forAnonymousSession(sessionId: string): BladeClient {
    let client = this.anonymousClients.get(sessionId)
    if (!client) {
      client = new BladeClient({ baseUrl: this.options.baseUrl, anonymousSessionId: sessionId, fetchImpl: this.options.fetchImpl, commandTransport: this.options.commandTransport })
      this.anonymousClients.set(sessionId, client)
    }
    return client
  }

  setBaseUrl(baseUrl: string): void {
    const nextBaseUrl = normalizeBaseUrl(baseUrl)
    if (nextBaseUrl === this.options.baseUrl) {
      return
    }
    for (const provider of this.toolProviders) provider.dispose()
    this.hub.disposeAll()
    for (const client of this.anonymousClients.values()) {
      client.hub.disposeAll()
      client.hub.disconnect()
    }
    this.anonymousClients.clear()
    this.options.baseUrl = nextBaseUrl
    this.plugins.resetCatalog()
    if (this.socketInstance) {
      this.socketInstance.removeAllListeners()
      this.socketInstance.disconnect()
      this.socketInstance = null
      this.hub._handleSocketReplaced()
      for (const listener of [...this.socketReplacementListeners]) {
        try {
          listener()
        } catch (error) {
          console.warn("[agent-client] socket 替换回调抛出异常：", error)
        }
      }
    }
  }

  /** 底层 Socket.IO 实例因后端地址变化而被替换时通知高级集成层。 */
  onSocketReplaced(listener: () => void): () => void {
    this.socketReplacementListeners.add(listener)
    return () => {
      this.socketReplacementListeners.delete(listener)
    }
  }

  socket(): TypedSocket {
    if (!this.socketInstance) {
      let handshakeEpoch: number | null = null
      let handshakeToken: string | null = null
      let embeddedUser: string | undefined
      let embeddedToken: string | undefined
      let handshakeCount = 0
      const socketEpoch = () => {
        if (this.browserSession) return this.browserEpoch()
        return this.resolveSocketToken() || this.hasExplicitBearerToken() ? null : handshakeCount
      }
      this.socketInstance = this.options.applicationTransport?.socket() ?? createSocket({
        baseUrl: this.options.baseUrl,
        token: () => {
          handshakeCount++
          handshakeEpoch = socketEpoch()
          handshakeToken = this.resolveSocketToken() ?? embeddedToken ?? null
          embeddedToken = undefined
          return handshakeToken
        },
      })
      if (!this.options.applicationTransport && !this.options.anonymousSessionId) {
        const session = this.browserSession ?? this.createBrowserSession({ epoch: socketEpoch, userId: () => embeddedUser })
        const socket = this.socketInstance
        let delay = 1_000
        let timer: ReturnType<typeof setTimeout> | undefined
        const wanted = (epoch: number) => handshakeEpoch === epoch && socketEpoch() === epoch &&
          socket === this.socketInstance && this.hub._wantsReconnect() && !socket.connected && !socket.active
        const schedule = (epoch: number, minimum: number, action: () => void) => {
          if (timer !== undefined || !wanted(epoch)) return
          timer = setTimeout(() => {
            timer = undefined
            if (wanted(epoch)) action()
          }, Math.max(delay, minimum))
          delay = Math.min(30_000, delay * 2)
        }
        const verify = async () => {
          const epoch = handshakeEpoch
          if (epoch === null || !wanted(epoch) || (!this.browserSession && !embeddedUser)) return
          const result = await session.check(epoch, !this.hasExplicitBearerToken())
          if (!result || !wanted(epoch)) return
          if (result === "unavailable") {
            schedule(epoch, 0, () => void verify())
          } else if (!this.browserSession) {
            // Pin the recovered handshake to the verified subject even if another
            // tab replaces the cookie before Socket.IO sends its connect packet.
            if (result.user.token) schedule(epoch, 0, () => {
              embeddedToken = result.user.token
              socket.connect()
            })
          } else if (!this.hasExplicitBearerToken() && (result.renewed || result.user.token && result.user.token !== handshakeToken)) {
            this.options.browserSession?.socketVerified(result.user)
          } else {
            // /me and Go may temporarily disagree within BO's verification cache.
            schedule(epoch, 5_000, () => socket.connect())
          }
        }
        socket.on("auth:login_rejected", ({ user_id }) => { embeddedUser = user_id })
        socket.on("connect", () => {
          embeddedUser = undefined
          clearTimeout(timer)
          timer = undefined
          delay = 1_000
        })
        socket.on("disconnect", reason => { if (reason === "io server disconnect") void verify() })
        socket.on("connect_error", error => {
          if ((error as Error & { data?: { status?: number } }).data?.status === 401) void verify()
        })
      }
    }
    return this.socketInstance
  }

  async requestCommand(event: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    this.browserSession?.assertPageActive()
    const send = () => new Promise<Record<string, unknown>>((resolve, reject) => {
      // biome-ignore lint/suspicious/noExplicitAny: event names are supplied by the typed session API
      ;(this.socket() as any).timeout(timeoutMs).emit(event, payload, (error: Error | null, ack?: Record<string, unknown>) => {
        if (error) reject(error)
        else resolve(ack ?? {})
      })
    })
    const transport = this.options.commandTransport
    const measure = event === "session:subscribe" || event === "session:subscribe_batch"
    const started = measure ? Date.now() : 0
    let result = "error"
    try {
      const handled = transport && (this.options.anonymousSessionId
        ? transport(event, payload, send, { anonymousSessionId: this.options.anonymousSessionId })
        : transport(event, payload, send))
      const pending = handled ?? send()
      if (!measure) return pending
      const ack = await pending
      result = ack?.ok === false ? "rejected" : "received"
      return ack
    } finally {
      if (measure) console.debug("[BA SDK] subscription", { event, result, durationMs: Date.now() - started, timeoutMs })
    }
  }

  async json<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    const response = await this.fetch(method, path, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { "content-type": "application/json" },
    })
    return readJsonResponse(response)
  }

  async jsonFromInit<T>(path: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase() as HttpMethod
    const headers = new Headers(init.headers)
    if (init.body != null && !isFormData(init.body) && !headers.has("content-type")) {
      headers.set("content-type", "application/json")
    }
    const response = await this.fetch(method, path, {
      body: init.body,
      credentials: init.credentials,
      headers,
      signal: init.signal,
    })
    return readJsonResponse(response)
  }

  async text(method: HttpMethod, path: string): Promise<string> {
    const response = await this.fetch(method, path)
    return response.text()
  }

  async textFromInit(path: string, init: RequestInit = {}): Promise<string> {
    const method = (init.method ?? "GET").toUpperCase() as HttpMethod
    const response = await this.fetch(method, path, {
      body: init.body,
      credentials: init.credentials,
      headers: init.headers,
      signal: init.signal,
    })
    return response.text()
  }

  async responseFromInit(path: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase() as HttpMethod
    return this.fetch(method, path, {
      body: init.body,
      credentials: init.credentials,
      headers: init.headers,
      signal: init.signal,
    })
  }

  async blob(method: HttpMethod, path: string): Promise<Blob> {
    const response = await this.fetch(method, path)
    return response.blob()
  }

  async formData(
    method: HttpMethod,
    path: string,
    form: FormData,
    options: { expectOk?: boolean; onUploadProgress?: (progress: UploadProgress) => void } = {},
  ): Promise<Response> {
    this.browserSession?.assertPageActive()
    if (options.onUploadProgress && !this.options.fetchImpl && typeof XMLHttpRequest !== "undefined") {
      return this.formDataWithUploadProgress(method, path, form, options)
    }
    return this.fetch(method, path, { body: form, expectOk: options.expectOk })
  }

  async fetch(
    method: HttpMethod,
    path: string,
    init: BladeFetchInit = {},
    isRetry = false,
  ): Promise<Response> {
    this.browserSession?.assertPageActive()
    const url = this.buildUrl(path)
    const isLogout = method === "POST" && url.pathname === this.buildUrl("/api/auth/logout").pathname
      && this.isSameBackendUrl(url)
    const epoch = this.browserEpoch()
    if (isLogout) this.cookieLogoutPending += 1
    try {
      if (isLogout) await this.refreshPromise
      const response = await (this.options.fetchImpl ?? fetch)(url.toString(), {
        method,
        body: init.body,
        credentials: init.credentials ?? "include",
        headers: this.buildHeaders(url, init.headers),
        signal: init.signal,
        redirect: init.redirect,
      })

      if (response.status === 401 && init.refreshOn401 !== false &&
        await this.retryUnauthorized(url, epoch, isRetry, init)) {
        return this.fetch(method, path, init, true)
      }

      if (init.expectOk !== false && !response.ok) {
        const detail = await extractErrorDetail(response)
        throw decorateAuthError(new BladeApiError(response, detail))
      }
      return response
    } finally {
      if (isLogout) this.cookieLogoutPending -= 1
    }
  }

  buildAuthedUrl(path: string): string {
    const url = buildBackendUrl(this.options.baseUrl, path)
    const token = this.resolveTokenForUrl(url)
    if (token) {
      url.searchParams.set("token", token)
    }
    return url.toString()
  }

  private buildHeaders(url: URL, headers?: HeadersInit): Headers {
    const result = new Headers(headers)
    if (!this.isSameBackendUrl(url)) {
      return result
    }
    result.set("X-Blade-Client", `${SDK_NAME}/${SDK_VERSION}`)
    if (this.browserSession) result.set("X-Blade-Browser-Session", "passive")
    const token = this.resolveRestToken()
    if (token) {
      result.set("Authorization", `Bearer ${token}`)
    }
    return result
  }

  private buildUrl(path: string): URL {
    return buildBackendUrl(this.options.baseUrl, path)
  }

  private baseUrlWithTrailingSlash(): string {
    return this.options.baseUrl.endsWith("/") ? this.options.baseUrl : `${this.options.baseUrl}/`
  }

  private isSameBackendUrl(url: URL): boolean {
    const base = new URL(this.baseUrlWithTrailingSlash())
    if (url.origin !== base.origin) {
      return false
    }
    const basePath = base.pathname.replace(/\/+$/, "")
    if (basePath === "") {
      return true
    }
    return url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)
  }

  private createBrowserSession(host: BrowserSession["host"]): BrowserSession {
    return new BrowserSession(host, () => this.fetch("GET", "/api/auth/me", {
      headers: { "X-Blade-Browser-Session": "passive" }, refreshOn401: false, expectOk: false,
    }), () => this.tryRefresh(true))
  }

  private browserEpoch(): number | null {
    const host = this.browserSession?.host
    if (!host || this.options.anonymousSessionId) return null
    const token = this.resolveRestToken()
    if (token && !token.startsWith("sk-blade-v3-web-") && token.split(".").length !== 3) return null
    return host.epoch()
  }

  private async retryUnauthorized(url: URL, epoch: number | null, isRetry: boolean, init: BladeFetchInit = {}): Promise<boolean> {
    if (!this.isSameBackendUrl(url) || this.cookieLogoutPending || this.browserEpoch() !== epoch) return false
    const queryToken = url.searchParams.get("token")
    if (new Headers(init.headers).has("Authorization") || init.credentials === "omit" ||
      (queryToken !== null && queryToken !== this.resolveRestToken())) return false
    if (this.browserSession && epoch !== null) {
      if (url.pathname !== this.buildUrl("/api/auth/me").pathname && url.pathname !== this.buildUrl(REFRESH_PATH).pathname) {
        const session = this.browserSession
        const result = await this.unlessAborted(() => session.check(epoch, !isRetry && !this.hasExplicitBearerToken()), init.signal)
        return !isRetry && result !== "unavailable" && !!result?.renewed && this.browserEpoch() === epoch && !init.signal?.aborted
      }
    }
    if (isRetry || !this.shouldRefreshFor401(url)) return false
    const status = await this.unlessAborted(() => this.tryRefresh(), init.signal)
    if (this.browserSession && init.expectOk !== false && url.pathname === this.buildUrl("/api/auth/me").pathname &&
      status !== 401 && !(status >= 200 && status < 300)) {
      // Startup hydration also consumes /me. A temporary refresh failure
      // must not be reported to it as a definitive rejection of the cookie.
      throw new BladeApiError(new Response(null, { status: 503 }), "暂时无法确认登录状态")
    }
    return status >= 200 && status < 300 && this.browserEpoch() === epoch
  }

  private shouldRefreshFor401(url: URL): boolean {
    const refreshUrl = this.buildUrl(REFRESH_PATH)
    return (
      this.isSameBackendUrl(url) &&
      url.pathname !== refreshUrl.pathname &&
      !this.hasExplicitBearerToken()
    )
  }

  private hasExplicitBearerToken(): boolean {
    return Boolean(this.resolveRestToken())
  }

  private async unlessAborted<T>(run: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
    if (!signal) return run()
    if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError")
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new DOMException("The operation was aborted.", "AbortError"))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      return await Promise.race([run(), aborted])
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  private async tryRefresh(passive = !!this.browserSession): Promise<number> {
    if (this.options.anonymousSessionId || this.cookieLogoutPending > 0) return 0
    if (this.refreshPromise) {
      return this.refreshPromise
    }

    this.refreshPromise = (async () => {
      try {
        const response = await (this.options.fetchImpl ?? fetch)(
          this.buildUrl(REFRESH_PATH).toString(),
          {
            method: "POST",
            credentials: "include",
            headers: { "X-Blade-Client": `${SDK_NAME}/${SDK_VERSION}`,
              ...(passive ? { "X-Blade-Browser-Session": "passive" } : {}),
            },
          },
        )
        if (response.ok) await this.options.onRefreshSuccess?.()
        return response.status
      } catch {
        return 0
      } finally {
        this.refreshPromise = null
      }
    })()

    return this.refreshPromise
  }

  private resolveTokenForUrl(url: URL): string | null {
    if (!this.isSameBackendUrl(url)) {
      return null
    }
    return this.resolveRestToken()
  }

  private resolveRestToken(): string | null {
    if (this.options.anonymousSessionId) return `ba-anonymous-${this.options.anonymousSessionId}`
    return this.resolveToken()
  }

  private resolveSocketToken(): string | null {
    if (this.options.anonymousSessionId) return `ba-anonymous-${this.options.anonymousSessionId}`
    if (this.runtimeToken !== undefined) return this.runtimeToken
    return resolveTokenOption(this.options.socketToken ?? this.options.token)
  }

  private resolveToken(): string | null {
    if (this.runtimeToken !== undefined) return this.runtimeToken
    return resolveTokenOption(this.options.token)
  }

  private formDataWithUploadProgress(
    method: HttpMethod,
    path: string,
    form: FormData,
    options: { expectOk?: boolean; onUploadProgress?: (progress: UploadProgress) => void },
    isRetry = false,
  ): Promise<Response> {
    const url = this.buildUrl(path)
    const headers = this.buildHeaders(url)
    const epoch = this.browserEpoch()

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open(method, url.toString(), true)
      xhr.withCredentials = true

      headers.forEach((value, key) => {
        xhr.setRequestHeader(key, value)
      })

      xhr.upload.onprogress = (event) => {
        options.onUploadProgress?.({
          loaded: event.loaded,
          total: event.lengthComputable ? event.total : undefined,
          percent: event.lengthComputable && event.total > 0 ? event.loaded / event.total : undefined,
        })
      }

      xhr.onerror = () => reject(new TypeError("Network request failed"))
      xhr.ontimeout = () => reject(new TypeError("Network request timed out"))
      xhr.onabort = () => reject(new DOMException("Request aborted", "AbortError"))
      xhr.onload = async () => {
        if (xhr.status === 401 && await this.retryUnauthorized(url, epoch, isRetry)) {
          resolve(this.formDataWithUploadProgress(method, path, form, options, true))
          return
        }

        const response = new Response(xhr.responseText, {
          status: xhr.status,
          statusText: xhr.statusText,
          headers: parseXhrHeaders(xhr.getAllResponseHeaders()),
        })
        if (options.expectOk !== false && !response.ok) {
          const detail = await extractErrorDetail(response.clone())
          reject(new BladeApiError(response, detail))
          return
        }
        options.onUploadProgress?.({ loaded: 1, total: 1, percent: 1 })
        resolve(response)
      }

      xhr.send(form)
    })
  }
}

function resolveTokenOption(
  tokenOption: string | (() => string | null | undefined) | undefined,
): string | null {
  const token = typeof tokenOption === "function" ? tokenOption() : tokenOption
  return token ? token : null
}

export interface UploadProgress {
  loaded: number
  total?: number
  percent?: number
}

/** Docker 给容器用的宿主机别名。浏览器里没有这条 DNS，怎么都解析不到。 */
const SANDBOX_ONLY_HOST = "host.docker.internal"

function normalizeBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  if (typeof window === "undefined") {
    return normalized
  }
  if (!normalized) {
    return window.location.origin
  }
  assertBrowserReachable(normalized)
  return normalized
}

/**
 * 浏览器里拿到 `host.docker.internal` 就当场报错，不猜、不改、不静默降级。
 *
 * 智能体在沙盒里开发应用时，手边的后端地址是 `BLADE_API_URL`
 * （`http://host.docker.internal:8020`），很容易被原样写进前端配置。这个地址只有
 * 容器里解析得到，用户浏览器打不开——登录授权页会直接白屏，而 `client_origin` 却是
 * 真实 IP，故障看起来毫无头绪。与其替换主机名去猜一个"可能对"的地址，不如立刻把
 * 原因说清楚：这类配置错误必须在开发阶段就暴露出来。
 */
function assertBrowserReachable(baseUrl: string): void {
  let hostname: string
  try {
    hostname = new URL(baseUrl, window.location.href).hostname
  } catch {
    return
  }
  if (hostname !== SANDBOX_ONLY_HOST) {
    return
  }
  throw new Error(
    `Blade Agent 地址 ${baseUrl} 只有沙盒内部解析得到，浏览器打不开。请把它改成用户浏览器能访问的地址（通常是访问这个应用时用的主机名 + Blade Server 端口）。`,
  )
}

function isFormData(value: BodyInit): boolean {
  return typeof FormData !== "undefined" && value instanceof FormData
}

function readJsonResponse<T>(response: Response): Promise<T> {
  if (response.status === 204 || response.headers.get("content-length") === "0") {
    return Promise.resolve(undefined as T)
  }
  return response.json() as Promise<T>
}

function parseXhrHeaders(rawHeaders: string): Headers {
  const headers = new Headers()
  for (const line of rawHeaders.trim().split(/[\r\n]+/)) {
    const separatorIndex = line.indexOf(":")
    if (separatorIndex <= 0) continue
    headers.append(line.slice(0, separatorIndex).trim(), line.slice(separatorIndex + 1).trim())
  }
  return headers
}
