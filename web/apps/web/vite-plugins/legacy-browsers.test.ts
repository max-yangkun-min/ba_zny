import { describe, expect, it } from "vitest"
import { isLegacyBrowserBuild, resolveBrowserTarget } from "./legacy-browsers"

describe("低版本浏览器构建开关", () => {
  it("默认不开启，构建目标保持 chrome103", () => {
    expect(isLegacyBrowserBuild({})).toBe(false)
    expect(resolveBrowserTarget({})).toBe("chrome103")
  })

  it("只认 VITE_LEGACY_BROWSERS=1", () => {
    expect(isLegacyBrowserBuild({ VITE_LEGACY_BROWSERS: "1" })).toBe(true)
    expect(isLegacyBrowserBuild({ VITE_LEGACY_BROWSERS: "true" })).toBe(false)
    expect(isLegacyBrowserBuild({ VITE_LEGACY_BROWSERS: "0" })).toBe(false)
  })

  it("开启后按 Chromium 90 / Firefox 78 降级", () => {
    expect(resolveBrowserTarget({ VITE_LEGACY_BROWSERS: "1" })).toEqual(["chrome90", "firefox78"])
  })
})
