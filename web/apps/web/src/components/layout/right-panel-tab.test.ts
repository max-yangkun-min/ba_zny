// @vitest-environment jsdom
import { beforeEach as beforeProfileTest } from "vitest"
import { seedOriginalProfile } from "../../agent/test/pack-profile-fixture"
import { describe, expect, it, vi } from "vitest"

// 这个 jsdom 版本给的 localStorage 只有壳、没有可用方法，而 ui-store 在模块顶层就要读它，
// 所以先铺一个最小实现，再动态 import 被测模块——静态 import 会被提升到打桩之前。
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

const { readStoredRightTab, rememberRightTab } = await import("@/agent")
const { resolveEffectiveTab } = await import("./RightPanel")

const FACTORY_TABS_WITH_BROWSER = ["vibe-preview", "browser", "files"]
const FACTORY_TABS_WITHOUT_BROWSER = ["vibe-preview", "files"]

describe("右侧页签落位优先级", () => {
  it("记住的页签在本会话可用时就用它", () => {
    expect(resolveEffectiveTab("browser", FACTORY_TABS_WITH_BROWSER, "files")).toBe("browser")
    expect(resolveEffectiveTab("files", FACTORY_TABS_WITH_BROWSER, "vibe-preview")).toBe("files")
  })

  // 记着「AI 正在使用电脑」，但这个会话智能体还没开过浏览器：不能直接掉到第一个
  // 页签，否则「有应用预览就落在预览、否则落在文件」那条默认判断整个被跳过。
  it("记住的页签在本会话不存在时，听默认落位建议", () => {
    expect(resolveEffectiveTab("browser", FACTORY_TABS_WITHOUT_BROWSER, "files")).toBe("files")
    expect(resolveEffectiveTab("vibe-board", FACTORY_TABS_WITHOUT_BROWSER, "vibe-preview")).toBe(
      "vibe-preview",
    )
  })

  it("默认落位建议本身也不可用时，退到第一个页签", () => {
    expect(resolveEffectiveTab("browser", FACTORY_TABS_WITHOUT_BROWSER, "vibe-board")).toBe(
      "vibe-preview",
    )
    expect(resolveEffectiveTab("browser", FACTORY_TABS_WITHOUT_BROWSER, undefined)).toBe(
      "vibe-preview",
    )
  })

  it("一个页签都没有时给出兜底值", () => {
    expect(resolveEffectiveTab("files", [], "vibe-preview")).toBe("preview")
  })
})

describe("右侧页签记忆", () => {
  it("记得住只在工作区出现的页签，不只是 ActiveRightTab 那几个", () => {
    for (const tab of ["files", "board", "git", "git-history", "vibe-preview", "browser"]) {
      rememberRightTab(tab)
      expect(readStoredRightTab()).toBe(tab)
    }
  })

  it("空值不覆盖已经记住的页签", () => {
    rememberRightTab("files")
    rememberRightTab("   ")
    expect(readStoredRightTab()).toBe("files")
  })
})

beforeProfileTest(seedOriginalProfile)
