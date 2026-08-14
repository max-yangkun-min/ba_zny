import { describe, expect, it } from "vitest"
import { resolveMobileViewportHeight } from "./use-mobile-viewport-height"

describe("移动端可视高度", () => {
  it("优先采用未缩放时的 VisualViewport 高度", () => {
    expect(
      resolveMobileViewportHeight({
        innerHeight: 844,
        visualHeight: 510.4,
        visualScale: 1,
      }),
    ).toBe(510)
  })

  it("用户缩放页面时保留 layout viewport，避免破坏缩放可访问性", () => {
    expect(
      resolveMobileViewportHeight({
        innerHeight: 844,
        visualHeight: 422,
        visualScale: 2,
      }),
    ).toBe(844)
  })

  it("不支持 VisualViewport 时回退到 window.innerHeight", () => {
    expect(resolveMobileViewportHeight({ innerHeight: 667 })).toBe(667)
  })
})
