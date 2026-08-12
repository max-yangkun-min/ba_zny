// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"

// ui-store 在模块顶层就要读 localStorage，jsdom 给的壳没有可用方法，先垫一个最小实现。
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

const { revealWorkspaceArtifact } = await import("./artifact-reveal")
const { useUiStore } = await import("../stores/ui-store")

const FILE_KEY = "docs/report.md"

function makeTarget(content: string) {
  return { type: "markdown" as const, content, title: "report.md", key: FILE_KEY, revision: Date.now() }
}

function resetStore() {
  useUiStore.setState({
    artifacts: [],
    activeRightTab: "situation",
    rightPanelCollapsed: true,
    rightPanelAutoJump: true,
  })
}

describe("revealWorkspaceArtifact 的 silentUpdate", () => {
  beforeEach(() => {
    resetStore()
  })

  it("首次揭示（silentUpdate 未传）会切到预览页签并展开面板", () => {
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY, { revealWhenCollapsed: true })
    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("preview")
    expect(state.artifacts.some((a) => a.key === FILE_KEY)).toBe(true)
  })

  it("silentUpdate 为真且已经打开时，只刷新内容，不重新抢页签焦点", () => {
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY, { revealWhenCollapsed: true })
    // 模拟用户手动切到别的页签。
    useUiStore.getState().setActiveRightTab("vibe-board")

    revealWorkspaceArtifact(makeTarget("v2"), FILE_KEY, {
      revealWhenCollapsed: true,
      silentUpdate: true,
    })

    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("vibe-board")
    expect(state.artifacts.find((a) => a.key === FILE_KEY)?.content).toBe("v2")
  })

  it("silentUpdate 为真但这个客户端本地从没见过这个文件时，仍然走完整揭示（不会真沉默丢更新）", () => {
    // 模拟：面板中途订阅/刷新页面，流式写入已经在别处进行中，服务端
    // content_delta 已经是 true，但这个客户端从没揭示过这个文件——不能因为
    // "沉默"就永远不揭示它。
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY, {
      revealWhenCollapsed: true,
      silentUpdate: true,
    })

    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("preview")
    expect(state.artifacts.find((a) => a.key === FILE_KEY)?.content).toBe("v1")
  })
})
