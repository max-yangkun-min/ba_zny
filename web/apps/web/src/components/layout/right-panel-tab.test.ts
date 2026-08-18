// @vitest-environment jsdom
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
const {
  buildPlainFileAreaTabs,
  extractEliteDesignSessionId,
  findLatestEliteDesignPreviewUri,
  resolveActivePlainFileAreaTab,
  resolveEffectiveTab,
} = await import("./RightPanel")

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

describe("普通聊天文件区页签", () => {
  it("当前会话有专业设计原型时显示并激活专业设计页签", () => {
    expect(
      buildPlainFileAreaTabs({
        hasPlan: false,
        hasBrowserMirror: false,
        hasComputerMirror: false,
        hasEliteDesignPreview: true,
      }),
    ).toEqual(["preview", "code", "elite-design"])

    expect(
      resolveActivePlainFileAreaTab({
        storeTab: "elite-design",
        hasBrowserMirror: false,
        hasComputerMirror: false,
        hasPlan: false,
        planTabActive: false,
        filePreviewMode: "preview",
        hasEliteDesignPreview: true,
      }),
    ).toBe("elite-design")
  })

  it("能从历史 tool_ui block 恢复专业设计原型 URL", () => {
    expect(
      findLatestEliteDesignPreviewUri([
        {
          id: "turn-1",
          sequence: 1,
          turn_id: "turn-1",
          loop_id: "root",
          role: "assistant",
          status: "completed",
          blocks: [
            {
              type: "tool_ui",
              tool_call_id: "call-1",
              content: {
                target: "preview",
                height: 240,
                title: "专业设计原型",
                resourceUri: "/elite-design/2026-0814-0931-y8u22xz8",
              },
            },
          ],
          tool_calls: [],
        },
      ]),
    ).toBe("/elite-design/2026-0814-0931-y8u22xz8")
  })

  it("能从专业设计 URL 解析设计会话 id", () => {
    expect(extractEliteDesignSessionId("/elite-design/sid-1?chat=0")).toBe("sid-1")
    expect(extractEliteDesignSessionId("/sol/elite-design/sess/sid-2")).toBe("sid-2")
    expect(extractEliteDesignSessionId("http://localhost:5927/elite-design/sid-3")).toBe("sid-3")
  })

  it("没有专业设计原型 URL 时不保留无效的专业设计选择", () => {
    expect(
      buildPlainFileAreaTabs({
        hasPlan: false,
        hasBrowserMirror: false,
        hasComputerMirror: false,
        hasEliteDesignPreview: false,
      }),
    ).toEqual(["preview", "code"])

    expect(
      resolveActivePlainFileAreaTab({
        storeTab: "elite-design",
        hasBrowserMirror: false,
        hasComputerMirror: false,
        hasPlan: false,
        planTabActive: false,
        filePreviewMode: "preview",
        hasEliteDesignPreview: false,
      }),
    ).toBe("preview")
  })

  it("agent 用过电脑镜像时显示并激活电脑镜像页签", () => {
    expect(
      buildPlainFileAreaTabs({
        hasPlan: false,
        hasBrowserMirror: false,
        hasComputerMirror: true,
        hasEliteDesignPreview: false,
      }),
    ).toEqual(["preview", "code", "app-mirror"])

    expect(
      resolveActivePlainFileAreaTab({
        storeTab: "app-mirror",
        hasBrowserMirror: false,
        hasComputerMirror: true,
        hasPlan: false,
        planTabActive: false,
        filePreviewMode: "preview",
        hasEliteDesignPreview: false,
      }),
    ).toBe("app-mirror")
  })

  it("没用过电脑镜像时不保留无效的电脑镜像选择", () => {
    expect(
      resolveActivePlainFileAreaTab({
        storeTab: "app-mirror",
        hasBrowserMirror: false,
        hasComputerMirror: false,
        hasPlan: false,
        planTabActive: false,
        filePreviewMode: "preview",
        hasEliteDesignPreview: false,
      }),
    ).toBe("preview")
  })
})

describe("右侧页签记忆", () => {
  // 「文件」「任务进度」「文件变更」「版本记录」只在软件工厂工作区出现，走的是组件内的
  // localTab，不进 activeRightTab。按 ActiveRightTab 过滤会把最常用的「文件」挡在门外。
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
