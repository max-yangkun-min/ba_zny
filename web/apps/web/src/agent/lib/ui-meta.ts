export interface UiMeta {
  resourceUri?: string
  resourceURI?: string
  resourceHTML?: string
  /** Historical projection: never resolve resourceUri again. */
  archived?: boolean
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
  if (raw.archived === true && !isNonEmptyString(raw.resourceHTML)) {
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
