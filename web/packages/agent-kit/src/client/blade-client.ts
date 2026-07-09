import { BladeApiError, type BladeFetchInit, type HttpMethod, extractErrorDetail } from "./rest"
import { ApiKeysResource } from "./resources/api-keys"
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
import { SoftwareFactoryResource } from "./resources/software-factory"
import { SolutionsResource } from "./resources/solutions"
import { UserPreferencesResource } from "./resources/user-preferences"
import { VibeCodingResource } from "./resources/vibe-coding"
import { createSocket, type TypedSocket } from "./socket"

export interface BladeClientOptions {
  baseUrl: string
  token?: string | (() => string | null | undefined)
  fetchImpl?: typeof fetch
  onRefreshSuccess?: () => void | Promise<void>
}

const REFRESH_PATH = "/api/auth/refresh"

export class BladeClient {
  private refreshPromise: Promise<boolean> | null = null
  private socketInstance: TypedSocket | null = null
  private storeRestTokenResolver: (() => string | null | undefined) | null = null
  private storeSocketTokenResolver: (() => string | null | undefined) | null = null
  readonly options: BladeClientOptions
  readonly apiKeys: ApiKeysResource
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
  readonly softwareFactory: SoftwareFactoryResource
  readonly solutions: SolutionsResource
  readonly userPreferences: UserPreferencesResource
  readonly vibeCoding: VibeCodingResource

  constructor(options: BladeClientOptions) {
    this.options = {
      ...options,
      baseUrl: normalizeBaseUrl(options.baseUrl),
    }
    this.apiKeys = new ApiKeysResource(this)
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
    this.softwareFactory = new SoftwareFactoryResource(this)
    this.solutions = new SolutionsResource(this)
    this.userPreferences = new UserPreferencesResource(this)
    this.vibeCoding = new VibeCodingResource(this)
  }

  _attachStoreRestTokenResolver(fn: () => string | null | undefined): void {
    this.storeRestTokenResolver = fn
  }

  _attachStoreSocketTokenResolver(fn: () => string | null | undefined): void {
    this.storeSocketTokenResolver = fn
  }

  setBaseUrl(baseUrl: string): void {
    const nextBaseUrl = normalizeBaseUrl(baseUrl)
    if (nextBaseUrl === this.options.baseUrl) {
      return
    }
    this.options.baseUrl = nextBaseUrl
    if (this.socketInstance) {
      this.socketInstance.removeAllListeners()
      this.socketInstance.disconnect()
      this.socketInstance = null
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
      !this.hasExplicitBearerToken()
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
    return this.resolveRestToken()
  }

  private resolveRestToken(): string | null {
    return this.resolveToken(this.storeRestTokenResolver)
  }

  private resolveSocketToken(): string | null {
    return this.resolveToken(this.storeSocketTokenResolver)
  }

  private resolveToken(resolver: (() => string | null | undefined) | null): string | null {
    const token =
      this.options.token === undefined
        ? resolver?.()
        : typeof this.options.token === "function"
          ? this.options.token()
          : this.options.token
    return token ? token : null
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
