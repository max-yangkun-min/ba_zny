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
  decorateAuthError,
  extractErrorDetail,
} from "./rest"
import { AuthResource } from "./resources/auth"
import { HeadlessResource } from "./resources/headless"
import { SessionsResource } from "./resources/sessions"
import { SessionHub } from "./session/hub"
import { createSocket, type TypedSocket } from "./socket"
import {
  type ServerVersionInfo,
  assertVersionCompatible,
} from "./version"

export interface BladeClientOptions {
  /** 后端地址，如 "https://blade.example.com"。浏览器里传空字符串则使用当前域名。 */
  baseUrl: string
  /**
   * 访问令牌（PAT）。不传时按 cookie 会话模式工作；
   * 浏览器场景也可以不传，改用 client.auth.login() 弹窗登录。
   */
  token?: string | (() => string | null | undefined)
  /**
   * Socket.IO 专用令牌。第一方应用可在 REST 继续使用 cookie 刷新的同时，
   * 把 cookie 换得的短期令牌只用于实时连接；不传时复用 token。
   */
  socketToken?: string | (() => string | null | undefined)
  /** login() 取得的令牌存放位置，默认 "local"（localStorage，刷新页面不掉登录）。 */
  tokenStorage?: TokenStorageMode
  fetchImpl?: typeof fetch
  onRefreshSuccess?: () => void | Promise<void>
}

const REFRESH_PATH = "/api/auth/refresh"

export class BladeClient {
  private refreshPromise: Promise<boolean> | null = null
  private socketInstance: TypedSocket | null = null
  private readonly socketReplacementListeners = new Set<() => void>()
  /** login() / setToken() 热挂载的令牌，优先级高于构造参数。 */
  private runtimeToken: string | null = null
  readonly options: BladeClientOptions
  readonly auth: AuthResource
  readonly headless: HeadlessResource
  readonly sessions: SessionsResource
  /** 实时会话中枢：client.sessions.connect() 内部使用，一般不直接访问。 */
  readonly hub: SessionHub
  /** 版本握手结果缓存：每个 client 实例只探测一次，不逐请求重复。 */
  private versionCheck: Promise<void> | null = null

  constructor(options: BladeClientOptions) {
    this.options = {
      ...options,
      baseUrl: normalizeBaseUrl(options.baseUrl),
    }
    this.auth = new AuthResource(this)
    this.headless = new HeadlessResource(this)
    this.sessions = new SessionsResource(this)
    this.hub = new SessionHub(this)
    if (this.options.token === undefined) {
      this.runtimeToken = readStoredToken(this.options.baseUrl)
    }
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
    const previousToken = this.resolveToken()
    this.runtimeToken = token
    const nextToken = this.resolveToken()
    if (previousToken !== nextToken) {
      this.hub.disposeAll()
    }
    writeStoredToken(this.options.baseUrl, token, this.options.tokenStorage ?? "local")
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

  /**
   * 版本握手：首次连接前查询 Server 版本，不匹配则抛 VersionMismatchError。
   * 结果缓存在实例上，失败的探测不缓存以便重试。
   */
  async ensureVersionCompatible(): Promise<void> {
    if (!this.versionCheck) {
      this.versionCheck = this.fetchServerVersion()
        .then(assertVersionCompatible)
        .catch((error) => {
          this.versionCheck = null
          throw error
        })
    }
    return this.versionCheck
  }

  /**
   * 读取 /api/version。接口存在但 404/响应不合法 → null（按旧 Server 处理）；
   * 网络层不可达（后端没启动、端口不通、代理配错）→ 抛连接错误。
   * 两者必须区分：把「后端没起」误报成「版本不匹配，请改用 agent-kit」
   * 会把开发者引向完全错误的排查方向。
   */
  private async fetchServerVersion(): Promise<ServerVersionInfo | null> {
    let response: Response
    try {
      response = await this.fetch("GET", "/api/version", { expectOk: false })
    } catch (error) {
      throw new Error(
        `无法连接到 Server（${this.options.baseUrl || "当前域名"}）。请确认后端已启动、地址与端口正确。`,
        { cause: error },
      )
    }
    if (!response.ok) return null
    try {
      const info = (await response.json()) as ServerVersionInfo
      return typeof info?.version === "string" ? info : null
    } catch {
      return null
    }
  }

  setBaseUrl(baseUrl: string): void {
    const nextBaseUrl = normalizeBaseUrl(baseUrl)
    if (nextBaseUrl === this.options.baseUrl) {
      return
    }
    // 后端地址是会话身份边界，不是普通传输重连。旧 session_id、历史快照
    // 和房间订阅都不能带到另一个后端；先在旧 socket 上释放并驱逐缓存。
    this.hub.disposeAll()
    this.options.baseUrl = nextBaseUrl
    // 换了后端就是换了一台 Server，旧的版本握手结论不再成立。
    this.versionCheck = null
    if (this.socketInstance) {
      this.socketInstance.removeAllListeners()
      this.socketInstance.disconnect()
      this.socketInstance = null
      // 换掉 socket 实例后必须让 hub 重绑监听：监听器绑在旧实例上，
      // 不重绑的话新连接上的事件全部收不到。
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
      this.socketInstance = createSocket({
        baseUrl: this.options.baseUrl,
        token: () => this.resolveSocketToken(),
      })
    }
    return this.socketInstance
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
    const url = this.buildUrl(path)
    const response = await (this.options.fetchImpl ?? fetch)(url.toString(), {
      method,
      body: init.body,
      credentials: init.credentials ?? "include",
      headers: this.buildHeaders(url, init.headers),
      signal: init.signal,
    })

    if (response.status === 401 && !isRetry && this.shouldRefreshFor401(url)) {
      const refreshed = await this.tryRefresh()
      if (refreshed) {
        return this.fetch(method, path, init, true)
      }
    }

    if (init.expectOk !== false && !response.ok) {
      const detail = await extractErrorDetail(response)
      throw decorateAuthError(new BladeApiError(response, detail))
    }
    return response
  }

  buildAuthedUrl(path: string): string {
    const url = new URL(this.toBaseRelativePath(path), this.baseUrlWithTrailingSlash())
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
    // REST 不做版本校验：SDK 身份只在 Socket.IO 握手声明（见 socket.ts）。
    // 长尾接口设计上就让第三方用原生 fetch 直接调，这里不该塞额外标头。
    const token = this.resolveRestToken()
    if (token) {
      result.set("Authorization", `Bearer ${token}`)
    }
    return result
  }

  private buildUrl(path: string): URL {
    return new URL(this.toBaseRelativePath(path), this.baseUrlWithTrailingSlash())
  }

  private baseUrlWithTrailingSlash(): string {
    return this.options.baseUrl.endsWith("/") ? this.options.baseUrl : `${this.options.baseUrl}/`
  }

  private toBaseRelativePath(path: string): string {
    return path.startsWith("/") ? path.slice(1) : path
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

  private async tryRefresh(): Promise<boolean> {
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
          },
        )
        if (!response.ok) {
          return false
        }
        await this.options.onRefreshSuccess?.()
        return true
      } catch {
        return false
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
    return this.resolveToken()
  }

  private resolveSocketToken(): string | null {
    if (this.runtimeToken) return this.runtimeToken
    return resolveTokenOption(this.options.socketToken ?? this.options.token)
  }

  private resolveToken(): string | null {
    if (this.runtimeToken) return this.runtimeToken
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
        if (xhr.status === 401 && !isRetry && this.shouldRefreshFor401(url)) {
          const refreshed = await this.tryRefresh()
          if (refreshed) {
            resolve(this.formDataWithUploadProgress(method, path, form, options, true))
            return
          }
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

function normalizeBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "")
  if (normalized || typeof window === "undefined") {
    return normalized
  }
  return window.location.origin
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
