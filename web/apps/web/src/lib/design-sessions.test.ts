import { describe, expect, it } from "vitest"
import { eliteDesignStudioPath, isEliteDesignSession } from "./design-sessions"

describe("专业设计会话判据", () => {
  it("按 solution_id 认出专业设计会话", () => {
    expect(isEliteDesignSession({ solution_id: "elite-design" })).toBe(true)
    expect(isEliteDesignSession({ solution_id: "app-dev" })).toBe(false)
    expect(isEliteDesignSession({})).toBe(false)
  })

  it("工作台路由是同源相对路径，并对会话 id 转义", () => {
    expect(eliteDesignStudioPath("2026-0907-1022-dgg6gfb1")).toBe(
      "/elite-design/2026-0907-1022-dgg6gfb1",
    )
    expect(eliteDesignStudioPath("a/b")).toBe("/elite-design/a%2Fb")
  })
})
