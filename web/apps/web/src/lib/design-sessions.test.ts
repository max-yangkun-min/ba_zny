import { describe, expect, it } from "vitest"
import {
  eliteDesignStudioPath,
  isEliteDesignSession,
  isSidebarVisibleSession,
} from "./design-sessions"

describe("专业设计会话判据", () => {
  it("按 solution_id 认出专业设计会话", () => {
    expect(isEliteDesignSession({ solution_id: "elite-design" })).toBe(true)
    expect(isEliteDesignSession({ solution_id: "app-dev" })).toBe(false)
    expect(isEliteDesignSession({})).toBe(false)
  })

  it("后台看板任务不进侧栏，专业设计任务进", () => {
    const backgroundTask = {
      session_type: "agent_board_task",
      solution_id: "app-dev",
      is_headless: true,
    }
    expect(isSidebarVisibleSession(backgroundTask)).toBe(false)
    // 人工接管的同类任务仍要显示。
    expect(isSidebarVisibleSession({ ...backgroundTask, is_headless: false })).toBe(true)
    expect(
      isSidebarVisibleSession({ ...backgroundTask, solution_id: "elite-design" }),
    ).toBe(true)
  })

  it("普通对话一律显示", () => {
    expect(isSidebarVisibleSession({ session_type: "coding" })).toBe(true)
  })

  it("工作台路由是同源相对路径，并对会话 id 转义", () => {
    expect(eliteDesignStudioPath("sid-1")).toBe("/elite-design/sid-1")
    expect(eliteDesignStudioPath("a/b")).toBe("/elite-design/a%2Fb")
  })
})
