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

  it("挂在软件工厂项目下时带项目号，和 /p/:id/chat/:sid 一致", () => {
    expect(eliteDesignStudioPath("sid-1", 86)).toBe("/p/86/elite-design/sid-1")
    expect(eliteDesignStudioPath("sid-1", "86")).toBe("/p/86/elite-design/sid-1")
  })

  it("没有项目时不硬拼 /p/ 的壳——那个地址点进去是死链", () => {
    // 对话自己的任务看板不是软件工厂项目，容器号拼不出 /p/{id} 页面。
    for (const missing of [undefined, null, "", "  "]) {
      expect(eliteDesignStudioPath("sid-1", missing)).toBe("/elite-design/sid-1")
    }
  })
})
