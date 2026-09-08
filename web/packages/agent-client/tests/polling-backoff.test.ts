import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PollingBackoff } from "../src/polling-backoff"
import { BladeApiError } from "../src/rest"

function httpError(status: number, retryAfter?: string) {
  return new BladeApiError(new Response(null, {
    status,
    headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
  }))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-09-08T00:00:00Z"))
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("PollingBackoff", () => {
  it.each([401, 403, 404])("stops deterministic HTTP %s until explicit reset", (status) => {
    const policy = new PollingBackoff(3000)
    policy.failed(httpError(status))
    vi.advanceTimersByTime(600_000)
    expect(policy.waitMs()).toBe(false)
    policy.reset()
    expect(policy.waitMs()).toBe(0)
  })

  it.each([
    [429, "120"],
    [503, "Tue, 08 Sep 2026 00:02:00 GMT"],
  ] as const)("honors HTTP %s Retry-After beyond the local backoff cap", (status, header) => {
    const policy = new PollingBackoff(3000)
    policy.failed(httpError(status, header))
    expect(policy.waitMs()).toBe(120_000)
    vi.advanceTimersByTime(119_999)
    expect(policy.waitMs()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(policy.waitMs()).toBe(0)
  })

  it("backs off network and server errors with stable jitter, caps and resets on success", () => {
    const policy = new PollingBackoff(3000)
    policy.failed(new TypeError("Failed to fetch"))
    expect(policy.waitMs()).toBe(4500)
    expect(policy.waitMs()).toBe(4500)
    policy.failed(httpError(502, "invalid"))
    expect(policy.waitMs()).toBe(9000)
    for (let i = 0; i < 100; i++) policy.failed(httpError(500))
    expect(policy.waitMs()).toBe(45_000)
    policy.reset()
    policy.failed(httpError(503))
    expect(policy.waitMs()).toBe(4500)
  })

  it("does not turn aborts or overflowing server delays into immediate retries", () => {
    const policy = new PollingBackoff(3000)
    policy.failed(new DOMException("aborted", "AbortError"))
    expect(policy.waitMs()).toBe(false)
    policy.reset()
    policy.failed(httpError(429, "999999999999999999999999999999999999"))
    expect(policy.waitMs()).toBe(false)
  })
})
