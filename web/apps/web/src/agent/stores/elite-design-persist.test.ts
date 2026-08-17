// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"

// ui-store 在模块顶层就读 localStorage（恢复已持久化的面板 URL），先铺最小实现再动态 import。
const memory = new Map<string, string>()
vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}))
vi.stubGlobal("localStorage", {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memory.set(key, value)
  },
  removeItem: (key: string) => {
    memory.delete(key)
  },
  clear: () => {
    memory.clear()
  },
})

const { sanitizeEliteDesignPreviewUri, useUiStore } = await import("./ui-store")

describe("elite-design 面板 URL 按会话持久化", () => {
  it("show 后按会话记住，并写进 localStorage（跨刷新可恢复）", () => {
    useUiStore.getState().setEliteDesignPreviewUri("s1", "/elite-design/design-1")
    expect(useUiStore.getState().eliteDesignPreviewUris.s1).toBe("/elite-design/design-1")
    const persisted = JSON.parse(memory.get("blade-elite-design-uris") ?? "{}")
    expect(persisted.s1).toBe("/elite-design/design-1")
  })

  it("按会话隔离：没 show 过的会话不出现该页签", () => {
    useUiStore.getState().setEliteDesignPreviewUri("s2", "/elite-design/design-2")
    const uris = useUiStore.getState().eliteDesignPreviewUris
    expect(uris.s2).toBe("/elite-design/design-2")
    expect(uris.s3).toBeUndefined()
  })

  it("持久化时去掉一次性播放和抽屉参数", () => {
    useUiStore.getState().setEliteDesignPreviewUri(
      "s4",
      "/elite-design/design-4?mode=demo&tab=module&play=1&chat=0&controls=0&foo=bar",
    )

    expect(useUiStore.getState().eliteDesignPreviewUris.s4).toBe("/elite-design/design-4?foo=bar")
    const persisted = JSON.parse(memory.get("blade-elite-design-uris") ?? "{}")
    expect(persisted.s4).toBe("/elite-design/design-4?foo=bar")
  })

  it("净化历史播放 URL，普通进入不自动播放", () => {
    expect(
      sanitizeEliteDesignPreviewUri("/elite-design/design-5?mode=demo&tab=story&play=1&chat=0&controls=0"),
    ).toBe("/elite-design/design-5")
  })

  it("当前播放 URL 不持久化也不净化，供 play-modules 立即打开演示", () => {
    const playUri = "/elite-design/design-6?mode=demo&tab=module&play=1&chat=0&controls=0"
    useUiStore.getState().setActiveEliteDesignPreviewUri("s6", playUri)

    expect(useUiStore.getState().activeEliteDesignPreviewUris.s6).toBe(playUri)
    expect(memory.get("blade-elite-design-uris")).not.toContain("design-6")
  })
})
