// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"


// use-create-session 的依赖链会读系统工作空间偏好，jsdom 里没有 matchMedia。
vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

const navigate = vi.hoisted(() => vi.fn())
const createSessionInGroupAndEnter = vi.hoisted(() =>
  vi.fn(async (_groupId: string, enter: (sessionId: string) => void) => {
    enter("s-new")
  }),
)

vi.mock("wouter", () => ({ useLocation: () => ["/chat", navigate] }))

const groups = [
  { id: "g1", name: "BA 开发", session_count: 4, instructions: "" },
  { id: "g2", name: "营销推广", session_count: 1, instructions: "", initiator: "ui" },
  { id: "sdk-folder", name: "SDK 文件夹", session_count: 0, instructions: "", initiator: "sdk" },
]

vi.mock("@/agent", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: "user-1" } }),
  useRuntimeFeaturesStore: () => false,
  useSessionStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ activeSessionId: null }),
  useSessionDetail: () => undefined,
  patchSessionCaches: vi.fn(),
  sessionsApi: { listSessionsPaginated: async (params: { chat_group_id?: string }) => ({ items: params.chat_group_id === "g1" ? [
    { id: "topic-ui", intent: "工作空间 UI 会话", chat_group_id: "g1", initiator: "ui" },
    { id: "topic-sdk", intent: "工作空间 SDK 会话", chat_group_id: "g1", initiator: "sdk" },
    { id: "topic-pa", intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 我的助手", chat_group_id: "g1", initiator: "ui", solution_id: "personal-assistant", biz_role_id: "main" },
  ] : [], total: params.chat_group_id === "g1" ? 3 : 0 }) },
  chatGroupsApi: { listChatGroups: async () => groups },
  reconcileSidebarSessionPage: (page: unknown) => page,
}))

vi.mock("../home/use-create-session", () => ({ createSessionInGroupAndEnter }))

vi.mock("@/hooks/use-nav-entries", () => ({ useNavEntries: () => [] }))
vi.mock("react-intersection-observer", () => ({
  useInView: () => ({ ref: vi.fn(), inView: false }),
}))
vi.mock("../settings/settings-dialog-store", () => ({ useSettingsDialog: () => ({ openSettings: vi.fn() }) }))
vi.mock("../chat-groups/create-chat-group", () => ({ CreateChatGroupDialog: () => null }))

import { useSidebarViewStore } from "@/stores/sidebar-view-store"

import { MobileSessionDrawer } from "./MobileSessionDrawer"

let root: Root | null = null
let host: HTMLDivElement | null = null
const onOpenChange = vi.fn()
const queuedFrames: FrameRequestCallback[] = []

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  useSidebarViewStore.setState({ views: {} })
  navigate.mockClear()
  onOpenChange.mockClear()
  createSessionInGroupAndEnter.mockReset()
  createSessionInGroupAndEnter.mockImplementation(async (_groupId, enter) => {
    enter("s-new")
  })
  queuedFrames.length = 0
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queuedFrames.push(callback)
    return 0
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  if (root) act(() => root?.unmount())
  root = null
  host?.remove()
  host = null
})

async function renderDrawer() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <MobileSessionDrawer open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    )
  })
  await act(async () => {
    await queryClient.refetchQueries()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return host
}

function button(label: string) {
  return [...document.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === label,
  )
}

describe("移动端抽屉的工作空间行", () => {
  it("点工作空间名：先关抽屉，导航延到下一帧", async () => {
    await renderDrawer()

    await act(async () => {
      ;[...document.querySelectorAll("button")]
        .find((element) => element.textContent?.includes("BA 开发"))
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await Promise.resolve()
    })

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(navigate).not.toHaveBeenCalled()

    await act(async () => {
      for (const frame of queuedFrames.splice(0)) frame(0)
      await Promise.resolve()
    })
    expect(navigate).toHaveBeenCalledWith("/chat/groups/g1")
  })

  it("点新建会话：在该工作空间下建会话、关抽屉、进入它", async () => {
    await renderDrawer()

    await act(async () => {
      button("在工作空间 BA 开发 中新建会话")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await Promise.resolve()
    })

    expect(createSessionInGroupAndEnter).toHaveBeenCalledWith("g1", expect.any(Function))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(navigate).toHaveBeenCalledWith("/chat/s-new")
    expect(queuedFrames).toHaveLength(0)
  })

  it("建会话失败：抽屉不关、不导航，按钮还能再点", async () => {
    createSessionInGroupAndEnter.mockRejectedValue(new Error("boom"))
    await renderDrawer()

    await act(async () => {
      button("在工作空间 BA 开发 中新建会话")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await Promise.resolve()
    })

    expect(navigate).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(button("在工作空间 BA 开发 中新建会话")?.hasAttribute("disabled")).toBe(false)
  })
})


it("移动端文件夹沿用桌面的 SDK 显示偏好", async () => {
  await renderDrawer()
  expect(button("在工作空间 SDK 文件夹 中新建会话")).toBeUndefined()
  expect(button("在工作空间 BA 开发 中新建会话")).toBeDefined()
  await act(async () => { button("展开工作空间 BA 开发")?.click(); await new Promise((resolve) => setTimeout(resolve, 0)) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(document.body.textContent).toContain("工作空间 UI 会话")
  expect(document.body.textContent).not.toContain("工作空间 SDK 会话")
  // 工作空间会话列表和下面的最近列表都要隐藏个人助手的内部 ID，不能只修一处。
  expect(document.body.textContent).toContain("我的助手")
  expect(document.body.textContent).not.toContain("personal-agent:")
  expect(document.body.textContent).not.toContain("99655a62")
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: true }))
  expect(button("在工作空间 SDK 文件夹 中新建会话")).toBeDefined()
  expect(document.body.textContent).toContain("工作空间 SDK 会话")
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: false }))
  expect(button("在工作空间 SDK 文件夹 中新建会话")).toBeUndefined()
  expect(document.body.textContent).not.toContain("工作空间 SDK 会话")
})
