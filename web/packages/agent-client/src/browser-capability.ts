/** Managed BSS browser policy, independent of whether Chrome is running. */
export interface BrowserCapability {
  enabled: boolean
  source: string
  reason: string
  revision: string
}

export const BROWSER_DISABLED_CODE = "BROWSER_DISABLED"

export class BrowserDisabledError extends Error {
  readonly code = BROWSER_DISABLED_CODE
  readonly retryable = false
  constructor(readonly source: string) {
    super("BROWSER_DISABLED: 浏览器已禁用，请联系管理员开启；不要重试或自行启动浏览器")
    this.name = "BrowserDisabledError"
  }
}

export function isBrowserDisabledError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const value = error as { code?: unknown; message?: unknown }
  return value.code === BROWSER_DISABLED_CODE || (typeof value.message === "string" && value.message.includes(`${BROWSER_DISABLED_CODE}:`))
}

type CapabilityClient = { json<T>(method: "GET", path: string): Promise<T> }
type AbortableCapabilityClient = { jsonFromInit<T>(path: string, init?: RequestInit): Promise<T> }

/** A capability query never creates or wakes a sandbox. */
export function getBrowserCapability(client: CapabilityClient, sessionId: string): Promise<BrowserCapability>
export function getBrowserCapability(client: AbortableCapabilityClient, sessionId: string, signal: AbortSignal): Promise<BrowserCapability>
export function getBrowserCapability(
  client: CapabilityClient | AbortableCapabilityClient,
  sessionId: string,
  signal?: AbortSignal,
): Promise<BrowserCapability> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/browser/capability`
  if ("jsonFromInit" in client && signal) return client.jsonFromInit<BrowserCapability>(path, { signal })
  if ("json" in client) return client.json<BrowserCapability>("GET", path)
  throw new TypeError("An abortable capability query requires a signal")
}
