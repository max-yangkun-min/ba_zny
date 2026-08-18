export interface UiMeta {
  resourceUri?: string
  resourceURI?: string
  resourceHTML?: string
  target: "inline" | "preview"
  height: number
  title?: string
}

export function isAppDevApplicationPreview(ui: UiMeta, isAppDev: boolean): boolean {
  return (
    isAppDev &&
    ui.target === "preview" &&
    !ui.resourceHTML &&
    Boolean(ui.resourceUri || ui.resourceURI)
  )
}

/**
 * blade elite-design show 推来的原型预览：resourceUri 指向内置的
 * /elite-design/<sessionId> 或 /sol/elite-design/sess/<sessionId> 路由。
 * 判据用 URL 路径前缀（同源相对或绝对皆可），命中则路由到右侧专属「专业设计」页签。
 */
export function isEliteDesignPreview(ui: UiMeta): boolean {
  if (ui.target !== "preview") return false
  const uri = ui.resourceUri ?? ui.resourceURI
  if (!uri) return false
  try {
    // 绝对 URL 取 pathname；相对 URL（如 "/elite-design/xx"）直接看前缀。
    const path = uri.startsWith("http") ? new URL(uri).pathname : uri
    return isEliteDesignPath(path)
  } catch {
    return isEliteDesignPath(uri)
  }
}

function isEliteDesignPath(path: string): boolean {
  return path.startsWith("/elite-design/") || path.startsWith("/sol/elite-design/sess/")
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

export function resolveBrowserResourceUri(
  value: string,
  browserHostname = typeof window === "undefined" ? "" : window.location.hostname,
): string {
  if (!browserHostname) return value
  try {
    const url = new URL(value)
    if (!LOOPBACK_HOSTS.has(url.hostname)) return value
    url.hostname = browserHostname
    return url.toString()
  } catch {
    return value
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

export function isUiMeta(value: unknown): value is UiMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const raw = value as Record<string, unknown>
  if (raw.target !== "inline" && raw.target !== "preview") {
    return false
  }
  if (!isPositiveNumber(raw.height)) {
    return false
  }
  if (
    !isNonEmptyString(raw.resourceHTML) &&
    !isNonEmptyString(raw.resourceUri) &&
    !isNonEmptyString(raw.resourceURI)
  ) {
    return false
  }
  if (raw.title != null && !isNonEmptyString(raw.title)) {
    return false
  }
  return true
}
