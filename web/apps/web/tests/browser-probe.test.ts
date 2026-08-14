import { describe, expect, it } from "vitest"
import {
  BROWSER_HEALTH_RETRY_LIMIT,
  BROWSER_POLL_FAIL_LIMIT,
  browserHealthRetryable,
  browserHealthShowsTab,
  isBrowserDormantError,
  isBrowserUnavailableError,
  nextBrowserPollDelayMs,
  statusOf,
} from "../src/components/browser/browser-probe"

describe("browser probe status", () => {
  it("treats 410 as dormant and 502/503 as unavailable", () => {
    expect(isBrowserDormantError({ status: 410 })).toBe(true)
    expect(isBrowserUnavailableError({ status: 502 })).toBe(true)
    expect(isBrowserUnavailableError({ status: 503 })).toBe(true)
    expect(isBrowserUnavailableError({ status: 500 })).toBe(false)
  })

  it("keeps the tab only for success or still-starting 503", () => {
    expect(browserHealthShowsTab(true)).toBe(true)
    expect(browserHealthShowsTab(false, 503)).toBe(true)
    expect(browserHealthShowsTab(false, 404)).toBe(false)
    expect(browserHealthShowsTab(false, 410)).toBe(true)
    expect(browserHealthShowsTab(false, 502)).toBe(false)
    expect(browserHealthShowsTab(false, statusOf({ status: 502 }))).toBe(false)
  })

  it("retries startup 502 before treating the browser as gone", () => {
    expect(browserHealthRetryable(502)).toBe(true)
    expect(browserHealthRetryable(503)).toBe(false)
    expect(browserHealthRetryable(404)).toBe(false)
    expect(browserHealthRetryable(410)).toBe(false)
    expect(BROWSER_HEALTH_RETRY_LIMIT).toBe(2)
  })

  it("backs off then stops after the fail limit", () => {
    expect(nextBrowserPollDelayMs(0)).toBe(3000)
    expect(nextBrowserPollDelayMs(1)).toBe(3000)
    expect(nextBrowserPollDelayMs(2)).toBe(6000)
    expect(nextBrowserPollDelayMs(BROWSER_POLL_FAIL_LIMIT)).toBeNull()
  })
})
