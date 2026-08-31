import { describe, expect, it } from "vitest"
import {
  canToggleComputer,
  computerDaemonVersion,
  computerOS,
  computerPlatformLabel,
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
  const at = (n: number) => `2026-08-2${n}T00:00:00+00:00`

  it("按接入时间排", () => {
    const sorted = sortComputers([
      computer({ id: "c", created_at: at(3) }),
      computer({ id: "a", created_at: at(1) }),
      computer({ id: "b", created_at: at(2) }),
    ])
    expect(sorted.map((c) => c.id)).toEqual(["a", "b", "c"])
  })

  // 这条是这个函数存在的理由：列表不能在用户眼皮底下重排。
  it("在线与可用状态怎么变，顺序都不变", () => {
    const base = [
      computer({ id: "a", label: "zeta", created_at: at(1) }),
      computer({ id: "b", label: "alpha", created_at: at(2) }),
      computer({ id: "c", label: "mid", created_at: at(3) }),
    ]
    const expected = ["a", "b", "c"]
    expect(sortComputers(base).map((c) => c.id)).toEqual(expected)

    // 中间那台上线并被勾选——原来的排序会把它顶到最前面
    const flipped = base.map((c) =>
      c.id === "c" ? { ...c, online: true, enabled: true } : { ...c, online: false },
    )
    expect(sortComputers(flipped).map((c) => c.id)).toEqual(expected)

    // 全部离线同理
    const allOffline = base.map((c) => ({ ...c, online: false, enabled: false }))
    expect(sortComputers(allOffline).map((c) => c.id)).toEqual(expected)
  })

  it("改名也不改变位置", () => {
    const before = sortComputers([
      computer({ id: "a", label: "aaa", created_at: at(1) }),
      computer({ id: "b", label: "bbb", created_at: at(2) }),
    ])
    const after = sortComputers([
      computer({ id: "a", label: "zzz", created_at: at(1) }),
      computer({ id: "b", label: "bbb", created_at: at(2) }),
    ])
    expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id))
  })

  it("接入时间相同时用名字兜底，保证顺序确定", () => {
    const sorted = sortComputers([
      computer({ id: "b", label: "beta", created_at: at(1) }),
      computer({ id: "a", label: "alpha", created_at: at(1) }),
    ])
    expect(sorted.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("不改动传入的数组", () => {
    const input = [computer({ id: "b", label: "b" }), computer({ id: "a", label: "a" })]
    sortComputers(input)
    expect(input.map((c) => c.id)).toEqual(["b", "a"])
  })
})

describe("computerOS", () => {
  // os 是 daemon 上报的 runtime.GOOS，各处自己 startsWith 一遍必然分叉
  it.each([
    ["darwin", "macos"],
    ["Darwin", "macos"],
    ["windows", "windows"],
    ["linux", "linux"],
    ["freebsd", "unknown"],
    ["", "unknown"],
  ] as const)("%s → %s", (os, expected) => {
    expect(computerOS(computer({ os }))).toBe(expected)
  })

  it("没有 os 字段时也不炸", () => {
    expect(computerOS(computer({ os: null }))).toBe("unknown")
  })
})

describe("computerPlatformLabel", () => {
  it("系统与架构都有时拼在一起", () => {
    expect(computerPlatformLabel(computer({ os: "darwin", arch: "arm64" }))).toBe(
      "darwin/arm64",
    )
  })

  it("信息不全时给出已知的那部分", () => {
    expect(computerPlatformLabel(computer({ os: "linux", arch: null }))).toBe("linux")
    expect(computerPlatformLabel(computer({ os: null, arch: "amd64" }))).toBe("amd64")
    expect(computerPlatformLabel(computer({ os: null, arch: null }))).toBe("")
  })
})

describe("computerDaemonVersion", () => {
  it("原样返回服务端存的完整串", () => {
    expect(
      computerDaemonVersion(computer({ daemon_version: "dev (bc3ad71d1)" })),
    ).toBe("dev (bc3ad71d1)")
  })

  it("未知时是空串，界面据此决定不显示", () => {
    expect(computerDaemonVersion(computer({ daemon_version: null }))).toBe("")
    expect(computerDaemonVersion(computer({ daemon_version: "  " }))).toBe("")
  })
})
