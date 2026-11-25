// @vitest-environment jsdom
import { beforeEach as beforeProfileTest } from "vitest"
import { seedOriginalProfile } from "../../agent/test/pack-profile-fixture"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, use, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "@/agent/schemas/projection"
import { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "@blade-hq/agent-react"

// 这个 jsdom 版本给的 localStorage 只有壳、没有可用方法，ui-store 在模块顶层就要读它/
// 订阅 matchMedia，所以先铺一个最小实现，再动态 import 被测/被 mock 的模块——静态
// import 会被提升到打桩之前（同 right-panel-tab.test.ts 的既有做法）。
const localStorageMemory = new Map<string, string>()
// 文件页签里的分栏（@blade-hq/ui 的 Resizable）靠 ResizeObserver 量尺寸，jsdom 没有它。
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}))
vi.stubGlobal("localStorage", {
  getItem: (key: string) => localStorageMemory.get(key) ?? null,
  setItem: (key: string, value: string) => {
    localStorageMemory.set(key, value)
  },
  removeItem: (key: string) => {
    localStorageMemory.delete(key)
  },
  clear: () => {
    localStorageMemory.clear()
  },
})

vi.mock("@/agent", async () => {
  const sessionStore = await import("@/agent/stores/session-store")
  const uiStore = await import("@/agent/stores/ui-store")
  const runtime = await import("@/agent/runtime")
  const sdk = await import("@blade-hq/agent-react")
  return {
    useBladeClient: sdk.useBladeClient,
    useSessionState: runtime.useSessionState,
    useSessionDetail: runtime.useSessionDetail,
    sendSessionMessage: vi.fn(),
    useSessionStore: sessionStore.useSessionStore,
    useUiStore: uiStore.useUiStore,
    readStoredRightTab: uiStore.readStoredRightTab,
    rememberRightTab: uiStore.rememberRightTab,
    apiFetch: vi.fn().mockRejectedValue(new Error("not mocked in RightPanel.test.tsx")),
    buildMessageContent: vi.fn((text: string) => text),
    getSocket: vi.fn(() => ({
      subscribeAgentBoardProject: vi.fn(),
      unsubscribeAgentBoardProject: vi.fn(),
      onAgentBoardTaskChanged: vi.fn(() => () => {}),
      onAgentBoardFileOp: vi.fn(() => () => {}),
    })),
    useCheckSkillFile: vi.fn(() => ({ exists: false, refetch: vi.fn() })),
    useSkills: vi.fn(() => ({ data: [] })),
  }
})

vi.mock("../browser/BrowserMirror", () => ({
  BrowserMirror: ({ sessionId }: { sessionId: string }) => <div data-testid="browser-mirror">{sessionId}</div>,
}))

const renderPack = vi.hoisted(() => vi.fn())
vi.mock("@/components/pack/PackFrame", () => ({
  PackFrame: ({ sessionId, component, onReady }: { sessionId: string; component: { id: string }; onReady?: () => void }) => {
    renderPack(sessionId)
    useEffect(() => {
      if (component.id !== "cases.slow") onReady?.()
    }, [component.id, onReady])
    return <button type="button" data-testid="pack-frame" onClick={onReady}>{sessionId}</button>
  },
}))

let outlineLoad: Promise<void> | undefined
vi.mock("./MessageOutlinePanel", () => ({
  MessageOutlinePanel: () => {
    if (outlineLoad) use(outlineLoad)
    return <div data-testid="message-outline">脉络</div>
  },
}))

const { AgentSession } = await import("@blade-hq/agent-client")
const { sessionRegistry } = await import("@/agent/runtime/session-registry")
const { useSessionStore } = await import("@/agent/stores/session-store")
const { useUiStore, rememberRightTab } = await import("@/agent/stores/ui-store")
const { apiFetch } = await import("@/agent")
const { RightPanel } = await import("./RightPanel")
const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient
const bladeClient = new BladeClient({
  baseUrl: "https://blade.test",
  token: "test-token",
  fetchImpl: async (input) => Response.json(
    String(input).endsWith("/api/config/capabilities")
      ? { status: "known", capabilities: ["browser.use"], expires_at: new Date(Date.now() + 60_000).toISOString() }
      : String(input).endsWith("/api/chat-groups") ? [] : { runtime_type: "sandbox", chat_group_id: null },
  ),
})

const seededTurns = new Map<string, TurnProjection[]>()
const seededStreaming = new Map<string, boolean>()

function registerSeededSession(sessionId: string) {
  sessionRegistry.registerStatic(
    sessionId,
    AgentSession.fromTurns(sessionId, seededTurns.get(sessionId) ?? [], {
      isStreaming: seededStreaming.get(sessionId) ?? false,
    }),
  )
}

function seedSession(sessionId: string | null) {
  if (useSessionStore.getState().activeSessionId !== sessionId) {
    useUiStore.getState().clearBrowserSelection()
  }
  if (sessionId && !sessionRegistry.isStatic(sessionId)) registerSeededSession(sessionId)
  useSessionStore.setState({ activeSessionId: sessionId })
}

async function renderPanel(workspace = false, workspaceInitialTab: string | null = workspace ? "files" : null) {
  const content = (
    <QueryClientProvider client={queryClient}>
      <BladeProvider client={bladeClient}>
      <RightPanel
        workspaceMode={workspace}
        workspaceInitialTab={workspaceInitialTab ?? undefined}
        extraTabs={workspace ? [{ id: "git", label: "版本记录", render: () => null }] : undefined}
      />
      </BladeProvider>
    </QueryClientProvider>
  )
  await act(async () => {
    root.render(content)
    // Await the real lazy renderers within act; cold module transformation
    // must not consume vi.waitFor's one-second UI assertion budget.
    await Promise.all([import("./FilePreviewTab"), import("../preview/PreviewPanel"), import("../browser/BrowserMirror")])
  })
  await vi.waitFor(() => expect(container.textContent).not.toContain("加载中..."))
}

/** 页签是 Radix Tabs：按下鼠标（mousedown）就切换，只派发 click 不会切。 */
function selectTab(tab: HTMLElement | null | undefined) {
  tab?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  useSessionStore.setState({ activeSessionId: null })
  sessionRegistry.reset()
  seededTurns.clear()
  seededStreaming.clear()
  useUiStore.setState({ activeRightTab: "preview", browserSelectedSessionId: null, rightPanelUnreadTabs: [] })
  localStorageMemory.clear()
  renderPack.mockClear()
  outlineLoad = undefined
  vi.mocked(apiFetch).mockReset()
  vi.mocked(apiFetch).mockRejectedValue(new Error("not mocked in RightPanel.test.tsx"))
})

describe("浏览器镜像按需连接", () => {
  it("旧会话的浏览器选择和跨刷新记忆不会在新会话挂载镜像", async () => {
    rememberRightTab("browser")
    seedSession("session-a")
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/browser/capability")) return { enabled: true }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    await vi.waitFor(() => expect(container.querySelector('button[aria-label="浏览器"]')).not.toBeNull())
    const browserButton = container.querySelector<HTMLButtonElement>('button[aria-label="浏览器"]')
    expect(browserButton).not.toBeNull()
    await act(async () => selectTab(browserButton))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => seedSession("session-b"))
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    act(() => seedSession("session-a"))
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    act(() => useUiStore.getState().setActiveRightTab("browser", "session-a"))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => root.unmount())
    root = createRoot(container)
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")
  })

  it("工作区重挂载保留本会话选择，切会话时不重放旧浏览器页签", async () => {
    seedSession("session-a")
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/browser/capability")) return { enabled: true }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel(true, null)
    await vi.waitFor(() => expect(container.querySelector('button[aria-label="浏览器"]')).not.toBeNull())
    const browserButton = container.querySelector<HTMLButtonElement>('button[aria-label="浏览器"]')
    expect(browserButton).toBeTruthy()
    await act(async () => selectTab(browserButton))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => root.unmount())
    root = createRoot(container)
    await renderPanel(true, null)
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => seedSession("session-b"))
    await renderPanel(true, null)
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("文件自动打开偏好", () => {
  it.each([true, false])("切换工作区页签后保留开关选择 %s", async (enabled) => {
    seedSession("file-auto-open")
    useUiStore.setState({ rightPanelAutoJump: enabled, artifacts: [], activeArtifactIndex: -1 })
    await renderPanel(true)
    const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled))
    expect(useUiStore.getState().filePreviewVisible).toBe(true)
    expect(container.querySelector(".right-panel-actions input")).toBeNull()
    await act(async () => selectTab(container.querySelector<HTMLButtonElement>('[aria-label="版本记录"]')))
    expect(useUiStore.getState().rightPanelAutoJump).toBe(enabled)
    expect(useUiStore.getState().filePreviewVisible).toBe(false)
    expect(toggle()).toBeNull()
    await act(async () => selectTab(container.querySelector<HTMLButtonElement>('[aria-label="文件"]')))
    expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled))
    expect(useUiStore.getState().filePreviewVisible).toBe(true)
    await act(async () => toggle()!.click())
    expect(useUiStore.getState().rightPanelAutoJump).toBe(!enabled)
  })
})

beforeProfileTest(seedOriginalProfile)

it("隐藏浏览器后立即移除页签、拒绝后续自动跳转与未读", async () => {
  seedSession("hidden-browser")
  vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
    if (typeof path === "string" && path.includes("/browser/capability")) return { enabled: true }
    throw new Error("not mocked")
  })
  await renderPanel()
  const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
  const profile = usePackProfileStore.getState().profile!
  await act(async () => {
    usePackProfileStore.setState({ profile: { ...profile, version: "hidden-browser", regions: { ...profile.regions, right: profile.regions.right.filter((c) => c.id !== "right.browser") }, hidden: ["right.browser"] } })
    useUiStore.getState().revealRightTab("browser", "hidden-browser")
    useUiStore.getState().markRightTabUnread("browser")
  })
  expect(container.querySelector('[aria-label="浏览器"]')).toBeNull()
  expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()
  expect(useUiStore.getState().activeRightTab).not.toBe("browser")
  expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("browser")
})

it("保留 main 的消息脉络页签，并按最终清单控制显示", async () => {
  seedSession("outline-session")
  await renderPanel()
  await act(async () => selectTab(container.querySelector('[aria-label="脉络"]')))
  await vi.waitFor(() => expect(container.querySelector('[data-testid="message-outline"]')).not.toBeNull())
  const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
  const profile = usePackProfileStore.getState().profile!
  await act(async () => {
    usePackProfileStore.setState({ profile: { ...profile, regions: { ...profile.regions, right: profile.regions.right.filter((c) => c.id !== "right.outline") } } })
  })
  expect(container.querySelector('[aria-label="脉络"]')).toBeNull()
  expect(container.querySelector('[data-testid="message-outline"]')).toBeNull()
})

it("lazily mounts an ordered pack tab, keeps it across session changes, and drops it when hidden", async () => {
  const profile = usePackProfileStore.getState().profile!
  usePackProfileStore.setState({ profile: {
    ...profile,
    regions: {
      ...profile.regions,
      right: [{ id: "cases.board", pack: "cases", entry: "board.html", title: "案件台", regions: ["right"], kind: "iframe" }, ...profile.regions.right],
    },
  } })
  seedSession("alpha")
  await renderPanel()
  expect(renderPack).not.toHaveBeenCalled()
  const tabs = container.querySelectorAll<HTMLElement>('[role="tab"]')
  expect(tabs[0]?.textContent).toBe("案件台")
  await act(async () => {
    selectTab(tabs[0])
    await import("@/components/pack/PackFrame")
  })
  await vi.waitFor(() => expect(container.querySelector('[data-testid="pack-frame"]')).toBeTruthy())
  const frame = container.querySelector('[data-testid="pack-frame"]')!
  for (const sessionId of ["beta", "gamma"]) {
    await act(async () => seedSession(sessionId))
    expect(container.querySelector('[data-testid="pack-frame"]')).toBe(frame)
    expect(frame.textContent).toBe(sessionId)
  }
  await act(async () => selectTab(container.querySelector('[role="tab"][aria-label="脉络"]')))
  expect(container.querySelector('[data-testid="pack-frame"]')).toBe(frame)
  await act(async () => usePackProfileStore.setState({ profile }))
  expect(container.querySelector('[data-testid="pack-frame"]')).toBeNull()
})

it.each([false, true])("keeps the displayed tab until the pack frame is ready (workspace=%s)", async (workspace) => {
  const profile = usePackProfileStore.getState().profile!
  usePackProfileStore.setState({ profile: {
    ...profile,
    regions: {
      ...profile.regions,
      right: [...profile.regions.right, { id: "cases.slow", pack: "cases", entry: "board.html", title: "案件台", regions: ["right"], kind: "iframe" }],
    },
  } })
  seedSession("pack-switch")
  await renderPanel(workspace, null)
  const select = (label: string) => selectTab(container.querySelector(`[role="tab"][aria-label="${label}"]`))
  await act(async () => select("脉络"))
  const outline = () => container.querySelector('[data-testid="message-outline"]')
  await vi.waitFor(() => expect(outline()).not.toBeNull())
  const currentOutline = outline()
  const frame = () => container.querySelector<HTMLButtonElement>('[data-testid="pack-frame"]')
  expect(frame()).toBeNull()

  await act(async () => {
    select("案件台")
    await import("@/components/pack/PackFrame")
  })
  await vi.waitFor(() => expect(frame()).not.toBeNull())
  expect(outline()).toBe(currentOutline)
  expect(frame()?.closest("[hidden]")).not.toBeNull()

  await act(async () => frame()?.click())
  expect(outline()).toBeNull()
  expect(frame()?.closest("[hidden]")).toBeNull()

  const target = Promise.withResolvers<void>()
  outlineLoad = target.promise
  await act(async () => select("脉络"))
  expect(frame()?.closest("[hidden]")).toBeNull()
  expect(outline()).toBeNull()

  await act(async () => target.resolve())
  await vi.waitFor(() => expect(outline()?.closest("[hidden]")).toBeNull())
  expect(outline()).not.toBeNull()
  expect(frame()?.closest("[hidden]")).not.toBeNull()
})

it("keeps the ordinary file preview and source controls distinct when the file tab is customized", async () => {
  const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
  const profile = usePackProfileStore.getState().profile!
  usePackProfileStore.setState({ profile: {
    ...profile,
    regions: { ...profile.regions, right: profile.regions.right.map((component) => component.id === "right.files"
      ? { ...component, title: "项目文件", title_override: true, icon: "rocket" }
      : component) },
  } })
  seedSession("file-mode-labels")
  await renderPanel()
  expect(container.querySelector('[role="tab"][aria-label="预览"]')?.textContent).toContain("预览")
  expect(container.querySelector('[role="tab"][aria-label="原文"]')?.textContent).toContain("原文")
  expect(container.querySelector('[role="tab"][aria-label="项目文件"]')).toBeNull()
})
