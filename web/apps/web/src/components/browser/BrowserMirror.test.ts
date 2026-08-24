import { describe, expect, it } from "vitest"
import { BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE } from "./BrowserMirror"

describe("BrowserMirror takeover copy", () => {
  it("uses the explicit takeover instruction when tab switching is blocked", () => {
    expect(BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE).toBe(
      '当前浏览器由AI操作，请先点右下角的"接管"按钮，中断AI的操作，再切换标签页',
    )
  })
})
