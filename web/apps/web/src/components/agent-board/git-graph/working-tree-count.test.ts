import { describe, expect, it } from "vitest"
import { formatChangeCount } from "./WorkingTreeDetail"

describe("formatChangeCount", () => {
  it("只显示条数：服务端没有截断时不该出现分数形式", () => {
    expect(formatChangeCount(3, 3)).toBe("3 个文件")
    expect(formatChangeCount(3)).toBe("3 个文件")
  })

  it("被截断时如实显示「已显示 / 总数」", () => {
    expect(formatChangeCount(500, 240122)).toBe("500 / 240122 个文件")
  })
})
