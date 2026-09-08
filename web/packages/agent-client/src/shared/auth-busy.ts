const DEFAULT_RETRY_AFTER_SECONDS = 1
const MAX_TIMER_DELAY_MS = 2_147_483_647

type AuthBusyData = {
  code?: unknown
  status?: unknown
  retry_after?: unknown
}

function errorData(error: unknown): AuthBusyData | null {
  if (typeof error !== "object" || error === null || !("data" in error)) return null
  const data = error.data
  return typeof data === "object" && data !== null ? (data as AuthBusyData) : null
}

/** Return the server-requested delay for a typed temporary auth rejection. */
export function authBusyRetryDelayMs(error: unknown): number | null {
  const data = errorData(error)
  if (data?.code !== "auth_busy" || Number(data.status) !== 429) return null
  const rawRetryAfter = data.retry_after
  const seconds = rawRetryAfter == null || String(rawRetryAfter).trim() === ""
    ? Number.NaN
    : Number(rawRetryAfter)
  const delaySeconds = Number.isFinite(seconds) && seconds >= 0
    ? seconds
    : DEFAULT_RETRY_AFTER_SECONDS
  return Math.min(delaySeconds * 1000, MAX_TIMER_DELAY_MS)
}

/** One pending manual reconnect for Socket.IO CONNECT_ERROR auth overloads. */
export class AuthBusyReconnect {
  private timer: ReturnType<typeof globalThis.setTimeout> | null = null

  get pending(): boolean {
    return this.timer !== null
  }

  schedule(error: unknown, reconnect: () => void): boolean {
    const delay = authBusyRetryDelayMs(error)
    if (delay === null) {
      this.cancel()
      return false
    }
    this.cancel()
    this.timer = globalThis.setTimeout(() => {
      this.timer = null
      reconnect()
    }, delay)
    return true
  }

  cancel(): void {
    if (this.timer === null) return
    globalThis.clearTimeout(this.timer)
    this.timer = null
  }
}
