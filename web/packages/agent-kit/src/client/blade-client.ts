import { BladeApiError, type BladeFetchInit, type HttpMethod, extractErrorDetail } from "./rest"
import { ApiKeysResource } from "./resources/api-keys"
import { AppDevTemplatesResource } from "./resources/app-dev-templates"
import { AuthResource } from "./resources/auth"
import { EnvBucketsResource } from "./resources/env-buckets"
import { GisResource } from "./resources/gis"
import { HeadlessResource } from "./resources/headless"
import { MemoriesResource } from "./resources/memories"
import { ModelsResource } from "./resources/models"
import { PublishedAppsResource } from "./resources/published-apps"
import { RegistryResource } from "./resources/registry"
import { RunsResource } from "./resources/runs"
import { ScenariosResource } from "./resources/scenarios"
import { SessionsResource } from "./resources/sessions"
import { SkillsResource } from "./resources/skills"
import { SolutionsResource } from "./resources/solutions"
import { UserPreferencesResource } from "./resources/user-preferences"
import { createSocket, type TypedSocket } from "./socket"
import type { BladeAuthStorage } from "./connection"

export interface BladeClientOptions {
  baseUrl?: string
  port?: number
  token?: string | (() => string | null | undefined)
  authStorage?: BladeAuthStorage | false
  fetchImpl?: typeof fetch
  onRefreshSuccess?: () => void | Promise<void>
}

const REFRESH_PATH = "/api/auth/refresh"

export class BladeClient {
  private refreshPromise: Promise<boolean> | null = null
  private socketInstance: TypedSocket | null = null
  private managedToken: string | null = null
  private readonly baseUrlChangeListeners = new Set<() => void>()
  private storeRestTokenResolver: (() => string | null | undefined) | null = null
  private storeSocketTokenResolver: (() => string | null | undefined) | null = null
  readonly options: BladeClientOptions & { baseUrl: string }
  readonly apiKeys: ApiKeysResource
  readonly appDevTemplates: AppDevTemplatesResource
  readonly auth: AuthResource
  readonly envBuckets: EnvBucketsResource
  readonly gis: GisResource
  readonly headless: HeadlessResource
  readonly memories: MemoriesResource
  readonly models: ModelsResource
  readonly publishedApps: PublishedAppsResource
  readonly registry: RegistryResource
  readonly runs: RunsResource
  readonly scenarios: ScenariosResource
  readonly sessions: SessionsResource
  readonly skills: SkillsResource
  readonly solutions: SolutionsResource
  readonly userPreferences: UserPreferencesResource

  constructor(options: BladeClientOptions = {}) {
    this.options = {
      ...options,
      baseUrl: resolveBladeBaseUrl(options),
    }
    this.apiKeys = new ApiKeysResource(this)
    this.appDevTemplates = new AppDevTemplatesResource(this)
    this.auth = new AuthResource(this)
    this.envBuckets = new EnvBucketsResource(this)
    this.gis = new GisResource(this)
    this.headless = new HeadlessResource(this)
    this.memories = new MemoriesResource(this)
    this.models = new ModelsResource(this)
    this.publishedApps = new PublishedAppsResource(this)
    this.registry = new RegistryResource(this)
    this.runs = new RunsResource(this)
    this.scenarios = new ScenariosResource(this)
    this.sessions = new SessionsResource(this)
    this.skills = new SkillsResource(this)
    this.solutions = new SolutionsResource(this)
    this.userPreferences = new UserPreferencesResource(this)
  }

  _attachStoreRestTokenResolver(fn: () => string | null | undefined): void {
    this.storeRestTokenResolver = fn
  }

  _attachStoreSocketTokenResolver(fn: () => string | null | undefined): void {
    this.storeSocketTokenResolver = fn
  }

  setBaseUrl(baseUrl: string): void {
    const nextBaseUrl = resolveBladeBaseUrl({ baseUrl })
    if (nextBaseUrl === this.options.baseUrl) {
      return
    }
    this.options.baseUrl = nextBaseUrl
    this.managedToken = null
    if (this.socketInstance) {
      this.socketInstance.removeAllListeners()
      this.socketInstance.disconnect()
      this.socketInstance = null
    }
    for (const listener of this.baseUrlChangeListeners) listener()
    void this.auth._handleBaseUrlChange()
  }

  onBaseUrlChange(listener: () => void): () => void {
    this.baseUrlChangeListeners.add(listener)
    return () => this.baseUrlChangeListeners.delete(listener)
  }

  get baseUrl(): string {
    return this.options.baseUrl ?? ""
  }

  _setManagedToken(token: string | null): void {
    this.managedToken = token
  }

  _reconnectSocketWithCurrentAuth(): void {
    if (!this.socketInstance) return
    this.socketInstance.disconnect()
    this.socketInstance.io.opts.withCredentials = !this.shouldOmitManagedCredentials(
      new URL(this.options.baseUrl),
    )
    this.socketInstance.connect()
  }

  _disconnectSocket(): void {
    this.socketInstance?.disconnect()
  }

  socket(): TypedSocket {
    if (!this.socketInstance) {
      this.socketInstance = createSocket({
        baseUrl: this.options.baseUrl,
        token: () => this.resolveSocketToken(),
        withCredentials: !this.shouldOmitManagedCredentials(new URL(this.options.baseUrl)),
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
    const managedTokenAtRequest = this.managedToken
    const response = await (this.options.fetchImpl ?? fetch)(url.toString(), {
      method,
      body: init.body,
      credentials: init.credentials ?? this.defaultCredentials(url),
      headers: this.buildHeaders(url, init.headers),
      signal: init.signal,
    })

    if (response.status === 401 && !isRetry && this.shouldRefreshFor401(url)) {
      const refreshed = await this.tryRefresh()
      if (refreshed) {
        return this.fetch(method, path, init, true)
      }
    }

    if (
      response.status === 401 &&
      managedTokenAtRequest &&
      this.managedToken === managedTokenAtRequest &&
      this.isSameBackendUrl(url)
    ) {
      void this.auth._handleUnauthorized()
    }

    if (init.expectOk !== false && !response.ok) {
      const detail = await extractErrorDetail(response)
      throw new BladeApiError(response, detail)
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
      !this.hasExplicitBearerToken() &&
      !this.managedToken
    )
  }

  private defaultCredentials(url: URL): RequestCredentials {
    return this.shouldOmitManagedCredentials(url) ? "omit" : "include"
  }

  private shouldOmitManagedCredentials(url: URL): boolean {
    return (
      !!this.managedToken &&
      typeof window !== "undefined" &&
      !!window.location?.origin &&
      url.origin !== window.location.origin
    )
  }

  private hasExplicitBearerToken(): boolean {
    return this.options.token !== undefined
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
    return this.resolveConfiguredToken(this.storeRestTokenResolver)
  }

  private resolveRestToken(): string | null {
    return this.resolveToken(this.storeRestTokenResolver)
  }

  private resolveSocketToken(): string | null {
    return this.resolveToken(this.storeSocketTokenResolver)
  }

  private resolveToken(resolver: (() => string | null | undefined) | null): string | null {
    return this.resolveConfiguredToken(resolver) || this.managedToken || null
  }

  private resolveConfiguredToken(
    resolver: (() => string | null | undefined) | null,
  ): string | null {
    const configuredToken =
      this.options.token === undefined
        ? resolver?.()
        : typeof this.options.token === "function"
          ? this.options.token()
          : this.options.token
    return configuredToken || null
  }

  private formDataWithUploadProgress(
    method: HttpMethod,
    path: string,
    form: FormData,
    options: { expectOk?: boolean; onUploadProgress?: (progress: UploadProgress) => void },
    isRetry = false,
  ): Promise<Response> {
    const url = this.buildUrl(path)
    const managedTokenAtRequest = this.managedToken
    const headers = this.buildHeaders(url)

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open(method, url.toString(), true)
      xhr.withCredentials = this.defaultCredentials(url) === "include"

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

        if (
          xhr.status === 401 &&
          managedTokenAtRequest &&
          this.managedToken === managedTokenAtRequest &&
          this.isSameBackendUrl(url)
        ) {
          void this.auth._handleUnauthorized()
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

export interface UploadProgress {
  loaded: number
  total?: number
  percent?: number
}

export function resolveBladeBaseUrl(
  options: Pick<BladeClientOptions, "baseUrl" | "port"> = {},
): string {
  const explicit = options.baseUrl?.trim() ?? ""
  if (explicit && options.port !== undefined) {
    throw new TypeError("baseUrl and port cannot be configured at the same time")
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
    throw new TypeError("port must be an integer between 1 and 65535")
  }

  let candidate = explicit
  if (!candidate) {
    if (typeof window === "undefined" || !window.location?.hostname) {
      throw new TypeError(
        "BladeClient requires baseUrl outside a browser, for example new BladeClient({ baseUrl: 'http://127.0.0.1:8020' })",
      )
    }
    const protocol = window.location.protocol
    if (protocol !== "http:" && protocol !== "https:") {
      throw new TypeError("BladeClient automatic baseUrl requires an HTTP(S) page")
    }
    const url = new URL(window.location.origin)
    url.port = String(options.port ?? 8020)
    url.pathname = "/"
    url.search = ""
    url.hash = ""
    candidate = url.toString()
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch (error) {
    throw new TypeError("baseUrl must be a valid HTTP(S) URL", { cause: error })
  }
  if (
    !/^https?:$/.test(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new TypeError(
      "baseUrl must be an HTTP(S) URL without embedded credentials, query, or fragment",
    )
  }
  return parsed.toString().replace(/\/+$/, "")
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
