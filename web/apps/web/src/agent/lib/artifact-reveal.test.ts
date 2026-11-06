// @vitest-environment jsdom
import { beforeEach as beforeProfileTest } from "vitest"
import { seedOriginalProfile } from "../test/pack-profile-fixture"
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
    activeRightTab: "preview",
    filePreviewVisible: true,
    activeArtifactIndex: -1,
    filePreviewMode: "preview",
    previewUnreadArtifactKeys: [],
    rightPanelUnreadTabs: [],
    rightPanelCollapsed: false,
    rightPanelAutoJump: true,
  })
}

describe("revealWorkspaceArtifact 的 silentUpdate", () => {
  beforeEach(() => {
    resetStore()
  })

  it("文件区内首次更新会自动激活文件", () => {
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY)
    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("preview")
    expect(state.artifacts.some((a) => a.key === FILE_KEY)).toBe(true)
  })

  it("silentUpdate 为真且已经打开时，只刷新内容，不重新抢页签焦点", () => {
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY)
    useUiStore.getState().setActiveRightTab("vibe-board")

    revealWorkspaceArtifact(makeTarget("v2"), FILE_KEY, {
      silentUpdate: true,
    })

    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("vibe-board")
    expect(state.artifacts.find((a) => a.key === FILE_KEY)?.content).toBe("v2")
  })

  it("silentUpdate 为真但这个客户端本地从没见过这个文件时，仍然走完整揭示（不会真沉默丢更新）", () => {
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY, {
      silentUpdate: true,
    })

    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("preview")
    expect(state.artifacts.find((a) => a.key === FILE_KEY)?.content).toBe("v1")
  })
})


describe("文件自动打开的范围", () => {
  beforeEach(resetStore)

  it.each([false, true])("切到其他页签不抢焦点，开关为 %s 时都保留原文件", (enabled) => {
    useUiStore.getState().pushArtifact(makeTarget("old"), "user")
    useUiStore.setState({ filePreviewVisible: false, activeRightTab: "browser", rightPanelAutoJump: enabled })
    revealWorkspaceArtifact({ ...makeTarget("new"), key: "other.md" }, "other.md")
    const state = useUiStore.getState()
    expect(state.activeRightTab).toBe("browser")
    expect(state.activeArtifactIndex).toBe(0)
    expect(state.previewUnreadArtifactKeys).toContain("other.md")
    expect(state.rightPanelAutoJump).toBe(enabled)
  })

  it("关闭开关后，文件区内也只更新内容与未读提示", () => {
    useUiStore.getState().pushArtifact(makeTarget("old"), "user")
    useUiStore.getState().setRightPanelAutoJump(false)
    revealWorkspaceArtifact({ ...makeTarget("new"), key: "other.md" }, "other.md")
    expect(useUiStore.getState().activeArtifactIndex).toBe(0)
    expect(useUiStore.getState().previewUnreadArtifactKeys).toContain("other.md")
  })

  it("开启时只激活文件，不触发顶层页签切换", () => {
    const activation = useUiStore.getState().rightTabActivationId
    revealWorkspaceArtifact(makeTarget("new"), FILE_KEY)
    expect(useUiStore.getState().activeArtifactIndex).toBe(0)
    expect(useUiStore.getState().rightTabActivationId).toBe(activation)
  })
})

describe("文件预览模式不会沿用其他文件的源码选择", () => {
  beforeEach(resetStore)

  it("清空文件后首个静默插入也回到预览", () => {
    const store = useUiStore.getState()
    store.pushArtifact(makeTarget("old"), "user")
    store.setFilePreviewMode("source")
    store.clearArtifacts()
    useUiStore.setState({ rightPanelCollapsed: true })
    revealWorkspaceArtifact(makeTarget("new"), FILE_KEY)
    store.activateLatestUnreadArtifact()
    expect(useUiStore.getState().filePreviewMode).toBe("preview")
  })

  it.each(["html", "markdown"] as const)("主动打开 %s（包括当前文件）回到渲染预览", (type) => {
    const target = { ...makeTarget("content"), type, key: type === "html" ? "index.html" : FILE_KEY }
    useUiStore.getState().pushArtifact(makeTarget("old"), "user")
    for (let attempt = 0; attempt < 2; attempt += 1) {
      useUiStore.getState().setFilePreviewMode("source")
      useUiStore.getState().pushArtifact(target, "user")
      expect(useUiStore.getState().filePreviewMode).toBe("preview")
    }
  })

  it("自动激活另一份文档时预览，同一文件的流式更新与保存保留源码模式", () => {
    const store = useUiStore.getState()
    store.pushArtifact({ ...makeTarget("old"), key: "other.md" }, "user")
    store.setFilePreviewMode("source")
    revealWorkspaceArtifact(makeTarget("v1"), FILE_KEY)
    expect(useUiStore.getState().filePreviewMode).toBe("preview")

    store.setFilePreviewMode("source")
    revealWorkspaceArtifact(makeTarget("v2"), FILE_KEY)
    revealWorkspaceArtifact(makeTarget("v3"), FILE_KEY, { silentUpdate: true })
    store.upsertArtifact(makeTarget("saved"), { reveal: false, activate: false })
    expect(useUiStore.getState().filePreviewMode).toBe("source")
    expect(useUiStore.getState().artifacts[1].content).toBe("saved")
  })

  it("静默更新其他文档不改变当前模式；切换、关闭与激活未读文件时默认预览", () => {
    const store = useUiStore.getState()
    store.pushArtifact(makeTarget("v1"), "user")
    store.setFilePreviewMode("source")
    store.upsertArtifact({ ...makeTarget("other"), key: "other.md" }, { reveal: false, activate: false })
    expect(useUiStore.getState().activeArtifactIndex).toBe(0)
    expect(useUiStore.getState().filePreviewMode).toBe("source")
    store.setActiveArtifact(0)
    expect(useUiStore.getState().filePreviewMode).toBe("source")
    store.setActiveArtifact(1)
    expect(useUiStore.getState().filePreviewMode).toBe("preview")
    store.setFilePreviewMode("source")
    store.markPreviewArtifactUnread(FILE_KEY)
    store.activateLatestUnreadArtifact()
    expect(useUiStore.getState().activeArtifactIndex).toBe(0)
    expect(useUiStore.getState().filePreviewMode).toBe("preview")
    store.setFilePreviewMode("source")
    store.closeArtifact(0)
    expect(useUiStore.getState().artifacts[0].key).toBe("other.md")
    expect(useUiStore.getState().filePreviewMode).toBe("preview")
  })
})

beforeProfileTest(seedOriginalProfile)
