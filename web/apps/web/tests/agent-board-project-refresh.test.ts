import { describe, expect, it } from "vitest"

import { projectRefetchInterval, shouldRefetchProjectOnCodeTab } from "../src/pages/project-refresh"

// 这两条判断在 e06b4bee8 之后都不再看当前标签页：项目记录还没到手这件事与用户停在
// 哪个标签页无关，用标签页当开关会让停在 chat 的用户永远看不到项目名。
// 所以这里逐标签页断言「结果相同」，而不是给某个标签页单独写一个期望值。
const PROJECT_TABS = ["chat", "board", "code", "git", "publish"]

describe("projectRefetchInterval", () => {
  it("项目记录还没到手时一直轮询，与停在哪个标签页无关", () => {
    for (const activeTab of PROJECT_TABS) {
      expect(projectRefetchInterval({ activeTab, hasRepo: false })).toBe(2_000)
    }
  })

  it("项目记录到手后停止轮询", () => {
    for (const activeTab of PROJECT_TABS) {
      expect(projectRefetchInterval({ activeTab, hasRepo: true })).toBe(false)
    }
  })
})

describe("shouldRefetchProjectOnCodeTab", () => {
  it("只要项目记录还没到手就立刻重取，不要求用户先切到哪个标签页", () => {
    for (const activeTab of PROJECT_TABS) {
      expect(shouldRefetchProjectOnCodeTab({ activeTab, hasRepo: false })).toBe(true)
      expect(shouldRefetchProjectOnCodeTab({ activeTab, hasRepo: true })).toBe(false)
    }
  })
})
