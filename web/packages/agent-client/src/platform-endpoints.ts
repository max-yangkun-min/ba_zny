export const PLATFORM_SERVICE_NAMES = [
  "os",
  "hub",
  "agent",
  "oauth",
  "llmGateway",
  "gitea",
  "tile",
] as const

export type PlatformServiceName = (typeof PLATFORM_SERVICE_NAMES)[number]

export interface PlatformEndpoints {
  services: Partial<Record<PlatformServiceName, string>>
}

export const EMPTY_PLATFORM_ENDPOINTS: PlatformEndpoints = Object.freeze({
  services: Object.freeze({}),
})

export interface LoadPlatformEndpointsOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function defaultDocumentBaseUrl(): string | undefined {
  if (typeof document === "undefined") return undefined
  if (document.querySelector("base[href]")) return document.baseURI
  if (typeof location !== "undefined" && location.origin) return `${location.origin}/`
  return document.baseURI
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeServiceUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null
  if (value.includes("?") || value.includes("#")) return null
  try {
    const url = new URL(value.trim())
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (url.username || url.password || url.search || url.hash) return null
    return url.toString().replace(/\/$/, "")
  } catch {
    return null
  }
}

export function parsePlatformEndpoints(value: unknown): PlatformEndpoints | null {
  if (!isRecord(value) || !isRecord(value.services)) return null

  const services: Partial<Record<PlatformServiceName, string>> = {}
  for (const name of PLATFORM_SERVICE_NAMES) {
    if (!(name in value.services)) continue
    const url = normalizeServiceUrl(value.services[name])
    if (!url) return null
    if (name === "agent" && new URL(url).pathname !== "/") return null
    services[name] = url
  }

  return { services }
}

export async function loadPlatformEndpoints(
  options: LoadPlatformEndpointsOptions = {},
): Promise<PlatformEndpoints> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const baseUrl = options.baseUrl ?? defaultDocumentBaseUrl()
  if (!fetchImpl || !baseUrl) return EMPTY_PLATFORM_ENDPOINTS

  const controller = new AbortController()
  const timeout = globalThis.setTimeout(() => controller.abort(), options.timeoutMs ?? 3_000)
  try {
    const response = await fetchImpl(new URL("config.json", baseUrl), {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
    if (!response.ok) return EMPTY_PLATFORM_ENDPOINTS
    return parsePlatformEndpoints(await response.json()) ?? EMPTY_PLATFORM_ENDPOINTS
  } catch {
    return EMPTY_PLATFORM_ENDPOINTS
  } finally {
    globalThis.clearTimeout(timeout)
  }
}

export function resolveServiceUrl(
  endpoints: PlatformEndpoints,
  name: PlatformServiceName,
  path = "",
): string | null {
  const baseUrl = endpoints.services[name]
  if (!baseUrl) return null
  if (!path) return baseUrl
  const pathReference = path.trimStart()
  if (
    path.includes("\\") ||
    pathReference.startsWith("//") ||
    /^[a-z][a-z0-9+.-]*:/i.test(pathReference)
  ) {
    return null
  }
  const base = new URL(`${baseUrl}/`)
  const target = new URL(path.replace(/^\/+/, ""), base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) {
    return null
  }
  return target.toString()
}
