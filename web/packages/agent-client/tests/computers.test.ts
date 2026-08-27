import { describe, expect, it } from "vitest"
import {
  canToggleComputer,
  computerState,
  sortComputers,
  type SessionComputer,
} from "../src/resources/computers"

function computer(overrides: Partial<SessionComputer> = {}): SessionComputer {
  return {
    id: "dmi_1",
    label: "mac-studio",
    created_at: "2026-08-26T12:00:00+00:00",
    online: true,
    enabled: false,
    is_primary: false,
    ...overrides,
  }
}

describe("computerState", () => {
  // "在线"和"本会话可用"是两件独立的事，四种组合都要有确定的说法。
  it.each([
    ["在线未启动", { online: true, enabled: false }, "idle"],
    ["离线未启动", { online: false, enabled: false }, "offline"],
    ["在线已启动", { online: true, enabled: true }, "enabled"],
    ["离线已启动", { online: false, enabled: true }, "enabled"],
  ] as const)("%s", (_name, patch, expected) => {
    expect(computerState(computer(patch))).toBe(expected)
  })

  it("主运行时压过其他状态", () => {
    expect(computerState(computer({ is_primary: true, online: false }))).toBe("primary")
  })
})

describe("canToggleComputer", () => {
  it("主运行时不能停用——那是会话自己的工作目录所在", () => {
    expect(canToggleComputer(computer({ is_primary: true }))).toBe(false)
  })

  it("其余都能动，离线的也能先启动", () => {
    expect(canToggleComputer(computer({ online: false }))).toBe(true)
  })
})

describe("sortComputers", () => {
  it("可用的在前，其次在线的，最后按名字", () => {
    const sorted = sortComputers([
      computer({ id: "d", label: "zeta", online: false }),
      computer({ id: "c", label: "alpha", online: true }),
      computer({ id: "b", label: "win-lab", online: false, enabled: true }),
      computer({ id: "a", label: "mac-studio", online: true, enabled: true }),
    ])
    expect(sorted.map((c) => c.id)).toEqual(["a", "b", "c", "d"])
  })

  it("不改动传入的数组", () => {
    const input = [computer({ id: "b", label: "b" }), computer({ id: "a", label: "a" })]
    sortComputers(input)
    expect(input.map((c) => c.id)).toEqual(["b", "a"])
  })
})
