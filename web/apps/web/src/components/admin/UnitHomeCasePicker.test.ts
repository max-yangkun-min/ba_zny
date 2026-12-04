import { describe, expect, it } from "vitest"
import { addCasePlaceholder } from "./UnitHomeCasePicker"

describe("addCasePlaceholder", () => {
  it("explains why nothing can be added", () => {
    expect(addCasePlaceholder(0, 0, 0)).toBe("案例库暂无案例")
    expect(addCasePlaceholder(1, 0, 1)).toBe("案例库里的案例都已添加")
    expect(addCasePlaceholder(6, 2, 4)).toBe("最多 4 个，已满")
    expect(addCasePlaceholder(3, 2, 1)).toBe("从案例库添加")
  })
})
