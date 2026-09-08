import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthBusyReconnect, authBusyRetryDelayMs } from "../src/shared/auth-busy"

describe("Socket.IO auth busy retry", () => {
  afterEach(() => vi.useRealTimers())

  it("只识别 typed auth_busy 并读取 retry_after", () => {
    expect(authBusyRetryDelayMs({ data: { code: "auth_busy", status: 429, retry_after: 3 } }))
      .toBe(3000)
    expect(authBusyRetryDelayMs({ data: { code: "auth_busy", status: 429 } })).toBe(1000)
    expect(authBusyRetryDelayMs({ data: { code: "invalid", status: 401 } })).toBeNull()
    expect(authBusyRetryDelayMs(new Error("network failure"))).toBeNull()
  })

  it("同一时刻只保留一个 timer，取消后不会重连", () => {
    vi.useFakeTimers()
    const retry = new AuthBusyReconnect()
    const reconnect = vi.fn()
    const busy = { data: { code: "auth_busy", status: 429, retry_after: 2 } }

    expect(retry.schedule(busy, reconnect)).toBe(true)
    expect(retry.pending).toBe(true)
    vi.advanceTimersByTime(1999)
    expect(reconnect).not.toHaveBeenCalled()
    retry.cancel()
    vi.runAllTimers()
    expect(reconnect).not.toHaveBeenCalled()
    expect(retry.pending).toBe(false)
  })
})
