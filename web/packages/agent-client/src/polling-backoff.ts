import { BladeApiError } from "./rest"

const MAX_BACKOFF_MS = 60_000
const MAX_TIMER_MS = 2_147_483_647

/** Scheduling policy for read-only polling; never sends or replays a request. */
export class PollingBackoff {
  private failures = 0
  private nextAt: number | false = 0

  constructor(private readonly intervalMs: number) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > MAX_BACKOFF_MS) {
      throw new RangeError("Polling interval must be between 0 and 60000 ms")
    }
  }

  reset(): void {
    this.failures = 0
    this.nextAt = 0
  }

  failed(error: unknown): void {
    if (
      (error instanceof Error && error.name === "AbortError") ||
      (error instanceof BladeApiError && error.status < 500 &&
        error.status !== 408 && error.status !== 429)
    ) {
      this.nextAt = false
      return
    }
    this.failures = Math.min(this.failures + 1, 10)
    const ceiling = Math.min(MAX_BACKOFF_MS, this.intervalMs * 2 ** this.failures)
    const backoff = Math.max(this.intervalMs, ceiling * (0.5 + Math.random() * 0.5))
    const header = error instanceof BladeApiError
      ? error.response.headers.get("Retry-After")?.trim()
      : undefined
    const retryAfter = header
      ? /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
      : 0
    const delay = Math.max(backoff, Number.isNaN(retryAfter) ? 0 : retryAfter)
    // Oversized server delays must not overflow browser timers into a hot loop.
    this.nextAt = delay > MAX_TIMER_MS ? false : Date.now() + delay
  }

  /** Zero means ready, false means stop, otherwise wait at least this many ms. */
  waitMs(): number | false {
    return this.nextAt === false ? false : Math.max(0, this.nextAt - Date.now())
  }
}
