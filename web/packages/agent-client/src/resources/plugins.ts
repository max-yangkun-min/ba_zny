import type { BladeClient } from "../blade-client"

export interface PluginFileOpener {
  id: string
  label: string
  extensions: string[]
  server: string
  resource: string
  default?: boolean
}

/**
 * 一个插件在当前用户眼里的展示信息，**与会话无关**。
 *
 * 连接器面板在首页（还没有 sessionId）也要显示插件名称和图标，所以这份目录
 * 只能依赖用户身份：它不激活任何插件、不启动沙盒、不读用户配置。
 */
export interface PluginCatalogEntry {
  /** 技术 ID：路径、授权、缓存与调用一律用它。 */
  name: string
  /** 包声明的业务名称；null 时界面回退到 `name`。 */
  display_name: string | null
  /**
   * 包内图标的 opaque token，没有可用图标时为 null。
   * 交给 `fetchPluginIcon`，**不是**路径，也不能直接当 URL 用。
   */
  icon: string | null
  /** 当前用户是否安装了它。 */
  auth_status?: "login_required" | "ready" | "expired" | "unavailable"
  installed: boolean
  /** Enable once when a new conversation is created. */
  default_enabled?: boolean
  /** False when this package manifest could not be read during refresh. */
  file_openers_known?: boolean
  file_openers?: PluginFileOpener[]
  connector?: boolean
}

let nextCatalogScope = 0

interface PluginCatalogResult {
  plugins: PluginCatalogEntry[]
  complete?: boolean
}

/**
 * 按用户读取的插件目录（无会话）。
 *
 * 图标只能通过带凭据的请求取字节，再转成 object URL——把 `<img>` 指向 API
 * 路径要靠 cookie，token 用户会拿到 401/403。
 */
export class PluginsResource {
  private catalogSnapshot: { baseUrl: string; token: string | null | undefined; result: PluginCatalogResult } | undefined
  private pendingCatalog: { baseUrl: string; token: string | null | undefined; request: Promise<PluginCatalogResult> } | undefined
  private scopeRevision = ++nextCatalogScope
  private catalogListeners = new Set<() => void>()

  constructor(private client: BladeClient) {}

  /** Observe the directory loaded by existing plugin surfaces without starting a request. */
  getCatalogSnapshot(): PluginCatalogEntry[] | undefined {
    return this.catalogSnapshot?.baseUrl === this.client.options.baseUrl && this.catalogSnapshot?.token === this.client.token ? this.catalogSnapshot?.result.plugins : undefined
  }

  /** An offline list cannot confirm that a previously opened plugin was removed. */
  isCatalogPartial(): boolean {
    return this.getCatalogSnapshot() !== undefined && this.catalogSnapshot?.result.complete === false
  }

  /** Changes when BladeClient switches the directory owner. */
  getCatalogScope(): number { return this.scopeRevision }

  /** @internal Called by BladeClient when changing the directory owner. */
  resetCatalog(): void {
    this.scopeRevision = ++nextCatalogScope
    this.catalogSnapshot = undefined
    this.pendingCatalog = undefined
    for (const listener of this.catalogListeners) listener()
  }

  subscribeCatalog(listener: () => void): () => void {
    this.catalogListeners.add(listener)
    return () => { this.catalogListeners.delete(listener) }
  }

  /**
   * 列出当前用户安装的插件及其展示信息。
   *
   * 服务端可能为了补齐名称/图标惰性获取包内容，但绝不激活插件、不连 MCP；
   * 单个插件的展示信息读不出来只会降级成占位，不会让整份目录失败。
   */
  catalog(init?: RequestInit): Promise<PluginCatalogResult> {
    const token = this.client.token
    const baseUrl = this.client.options.baseUrl
    if (!init && this.pendingCatalog && this.pendingCatalog.token === token && this.pendingCatalog.baseUrl === baseUrl) return this.pendingCatalog.request
    const scope = this.scopeRevision
    const request = this.client.jsonFromInit<PluginCatalogResult>("/api/plugins/catalog", init).then((result) => {
      if (scope === this.scopeRevision && token === this.client.token && baseUrl === this.client.options.baseUrl) {
        this.catalogSnapshot = { baseUrl, token, result }
        for (const listener of this.catalogListeners) listener()
      }
      return result
    }).finally(() => {
      if (this.pendingCatalog?.request === request) this.pendingCatalog = undefined
    })
    if (!init) this.pendingCatalog = { baseUrl, token, request }
    return request
  }

  /** Load once on demand; share both the snapshot and any request already in flight. */
  ensureCatalog(): Promise<PluginCatalogResult> {
    if (this.catalogSnapshot && this.getCatalogSnapshot()) return Promise.resolve(this.catalogSnapshot.result)
    return this.catalog()
  }

  /** 取一个插件的包内图标字节（用户级，不需要会话）。 */
  fetchIcon(name: string): Promise<Blob> {
    return this.client.blob("GET", `/api/plugins/${encodeURIComponent(name)}/icon`)
  }

  /** 带凭据的图标地址；能直接用 blob URL 的地方优先用 `fetchIcon`。 */
  iconUrl(name: string): string {
    return this.client.buildAuthedUrl(`/api/plugins/${encodeURIComponent(name)}/icon`)
  }
}
