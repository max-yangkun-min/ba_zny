import { describe, expect, it } from "vitest"
import {
  BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE,
  isRetryableBrowserStreamError,
  isTerminalBrowserStreamError,
} from "./BrowserMirror"

describe("BrowserMirror takeover copy", () => {
  it("uses the explicit takeover instruction when tab switching is blocked", () => {
    expect(BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE).toBe(
      '当前浏览器由AI操作，请先点右下角的"接管"按钮，中断AI的操作，再切换标签页',
    )
  })
})

describe("BrowserMirror stream errors", () => {
  it("stops retries only after the first-frame timeout", () => {
    expect(
      isTerminalBrowserStreamError({ type: "error", code: "first_frame_timeout" }),
    ).toBe(true)
    expect(isTerminalBrowserStreamError({ type: "error", code: "BROWSER_DISABLED" })).toBe(true)
    expect(isTerminalBrowserStreamError({ type: "error" })).toBe(false)
    expect(isTerminalBrowserStreamError({ type: "error", code: "chrome_starting" })).toBe(false)
  })

  it("keeps retrying while a recording owns the browser foreground", () => {
    expect(
      isRetryableBrowserStreamError({ type: "error", code: "recording_front_busy" }),
    ).toBe(true)
    expect(isRetryableBrowserStreamError({ type: "error" })).toBe(false)
    expect(
      isRetryableBrowserStreamError({ type: "error", code: "first_frame_timeout" }),
    ).toBe(false)
  })
})
