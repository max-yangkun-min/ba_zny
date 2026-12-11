// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"


// 侧栏工作空间行的「新建会话」把 use-create-session 拉进了 UnifiedSidebar 的依赖链，
// 那条链会读系统工作空间偏好，而 jsdom 里没有 matchMedia。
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
const locationRef = vi.hoisted(() => ({ value: "/chat" }))

vi.mock("wouter", () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useLocation: () => [locationRef.value, navigate],
}))

const sidebarSessions = vi.hoisted(() => ({
  items: [] as import("@/agent").SessionInfo[],
  total: null as number | null,
  calls: 0,
}))
const currentSessionState = vi.hoisted(() => ({
  sessions: [] as import("@/agent").SessionInfo[],
  activeSessionId: null as string | null,
}))

const groups = [
  { id: "g1", name: "BA 开发", session_count: 4 },
  { id: "g2", name: "营销推广", session_count: 1, initiator: "ui" },
  { id: "sdk-folder", name: "SDK 文件夹", session_count: 0, initiator: "sdk" },
]

vi.mock("@/agent", () => ({
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) =>
    selector({ user: { id: "user-1" } }),
  useSessionStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) =>
      selector({ ...currentSessionState, setActiveSession: () => {}, clearActiveSession: () => {} }),
    {
      getState: () => ({ ...currentSessionState, setActiveSession: () => {}, clearActiveSession: () => {} }),
    },
  ),
  useSessionDetail: (sessionId: string | null) =>
    currentSessionState.sessions.find((session) => session.id === sessionId),
  findCachedSession: (sessionId: string) =>
    currentSessionState.sessions.find((session) => session.id === sessionId),
  patchSessionCaches: vi.fn(),
  pinSessionEverywhere: vi.fn(),
  deleteSessionEverywhere: vi.fn(),
  sessionsApi: {
    listSessionsPaginated: async (params: { chat_group_id?: string }) => {
      sidebarSessions.calls += 1
      const items = sidebarSessions.items.filter((session) => !params.chat_group_id || session.chat_group_id === params.chat_group_id)
      return { items, total: sidebarSessions.total ?? items.length }
    },
  },
  chatGroupsApi: { listChatGroups: async () => groups },
  reconcileSidebarSessionPage: (page: unknown) => page,
}))

vi.mock("@/hooks/use-nav-entries", () => ({ useNavEntries: () => [] }))
vi.mock("react-intersection-observer", () => ({
  useInView: () => ({ ref: vi.fn(), inView: false }),
}))
vi.mock("../session/useSessionImport", () => ({ useSessionImport: () => ({}) }))
vi.mock("../session/SessionSearchDialog", () => ({ SessionSearchDialog: () => null }))
vi.mock("../layout/SidebarBrandMark", () => ({ SidebarBrandMark: () => null }))
vi.mock("../layout/SidebarUserFooter", () => ({ SidebarUserFooter: () => null }))
vi.mock("../home/HomeSessionItem", () => ({
  HomeSessionItem: ({ session, batch }: { session: { id: string; intent: string }; batch?: { checked: boolean; onToggle: (checked: boolean) => void } }) => (
    <div data-session-id={session.id}>
      {batch ? <input type="checkbox" aria-label="选择这条对话" checked={batch.checked} onChange={(event) => batch.onToggle(event.target.checked)} /> : null}
      {session.intent}
    </div>
  ),
}))
vi.mock("../layout/BrandLogos", () => ({ BrandLogos: () => null }))
vi.mock("../chat-groups/create-chat-group", () => ({ CreateChatGroupDialog: () => null }))


import { deleteSessionEverywhere } from "@/agent"
import { UnifiedSidebar } from "./UnifiedSidebar"
import { useSidebarViewStore } from "@/stores/sidebar-view-store"

let root: Root | null = null
let host: HTMLDivElement | null = null

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  locationRef.value = "/chat"
  navigate.mockClear()
  window.localStorage.clear()
  sidebarSessions.items = []
  sidebarSessions.total = null
  sidebarSessions.calls = 0
  currentSessionState.sessions = []
  currentSessionState.activeSessionId = null
  useSidebarViewStore.setState({ views: {} })
})

afterEach(() => {
  if (root) act(() => root?.unmount())
  root = null
  host?.remove()
  host = null
})

async function renderSidebar() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <UnifiedSidebar />
      </QueryClientProvider>,
    )
  })
  await act(async () => {
    await queryClient.refetchQueries()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return host
}

function groupTitleButton(name: string) {
  return [...document.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.includes(`工作空间 ${name}，并查看工作空间详情`),
  )
}

function groupExpanded(name: string): string | null {
  const arrow = [...document.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.endsWith(`工作空间 ${name}`),
  )
  return arrow?.getAttribute("aria-expanded") ?? null
}

describe("侧栏工作空间标题点击", () => {
  it("点标题既展开工作空间又跳转到工作空间详情", async () => {
    await renderSidebar()
    expect(groupExpanded("BA 开发")).toBe("false")

    await act(async () => {
      groupTitleButton("BA 开发")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await Promise.resolve()
    })

    expect(groupExpanded("BA 开发")).toBe("true")
    expect(navigate).toHaveBeenCalledWith("/chat/groups/g1")
  })

  it("再点一次收起工作空间，但仍会跳转到工作空间详情", async () => {
    await renderSidebar()
    const clickTitle = async () => {
      await act(async () => {
        groupTitleButton("BA 开发")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
        await Promise.resolve()
      })
    }

    await clickTitle()
    expect(groupExpanded("BA 开发")).toBe("true")

    navigate.mockClear()
    await clickTitle()

    expect(groupExpanded("BA 开发")).toBe("false")
    expect(navigate).toHaveBeenCalledWith("/chat/groups/g1")
  })

  it("折叠箭头仍然只开合、不跳转", async () => {
    await renderSidebar()
    const arrow = [...document.querySelectorAll("button")].find((button) =>
      button.getAttribute("aria-label") === "展开工作空间 BA 开发",
    )
    expect(arrow).toBeTruthy()

    await act(async () => {
      arrow?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await Promise.resolve()
    })

    expect(groupExpanded("BA 开发")).toBe("true")
    expect(navigate).not.toHaveBeenCalled()
  })
})

it("整块工作空间收起后保留最近会话和各工作空间的展开状态", async () => {
  sidebarSessions.items = [{
    id: "recent", intent: "最近会话", status: "completed", solution_id: "general_chat",
    created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z",
  }]
  await renderSidebar()
  await act(async () => {
    groupTitleButton("BA 开发")?.click()
    await Promise.resolve()
  })
  expect(groupExpanded("BA 开发")).toBe("true")

  act(() => host!.querySelector<HTMLButtonElement>('[aria-label="收起工作空间列表"]')?.click())
  expect(host!.querySelector('[aria-label="展开工作空间列表"]')?.getAttribute("aria-expanded")).toBe("false")
  expect(groupTitleButton("BA 开发")).toBeUndefined()
  expect(host!.textContent).toContain("最近会话")
  expect(JSON.parse(localStorage.getItem("blade-sidebar-view:user-1") ?? "{}").groupsCollapsed).toBe(true)

  act(() => host!.querySelector<HTMLButtonElement>('[aria-label="展开工作空间列表"]')?.click())
  expect(groupExpanded("BA 开发")).toBe("true")
})

it("直达旧会话时直接显示当前会话，不等侧栏翻到它所在的分页", async () => {
  const base = { status: "completed" as const, solution_id: "general_chat" }
  sidebarSessions.items = [{
    ...base, id: "recent", intent: "最近会话",
    created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z",
  }]
  sidebarSessions.total = 3
  currentSessionState.sessions = [{
    ...base, id: "old", intent: "旧会话的新回复",
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-09-23T00:00:00Z",
  }]
  currentSessionState.activeSessionId = "old"
  locationRef.value = "/chat/old"

  await renderSidebar()

  const ids = [...host!.querySelectorAll("[data-session-id]")].map((node) => node.getAttribute("data-session-id"))
  expect(ids).toEqual(["old", "recent"])
  expect(sidebarSessions.calls).toBeLessThanOrEqual(2)
})


it("统一列表过滤 SDK 并在不同显示方式中保留工作空间与置顶会话", async () => {
  const base = { status: "completed" as const, created_at: "2026-09-18T00:00:00Z", updated_at: "2026-09-18T00:00:00Z", solution_id: "general_chat" }
  sidebarSessions.items = [
    { ...base, id: "pin", intent: "置顶任务", is_pinned: true, chat_group_id: "g1" },
    { ...base, id: "group-ui", intent: "工作空间任务", chat_group_id: "g1", initiator: "ui" },
    { ...base, id: "group-sdk", intent: "SDK 工作空间任务", chat_group_id: "g1", initiator: "sdk" },
    { ...base, id: "recent", intent: "最近任务" },
    { ...base, id: "sdk", intent: "SDK 任务", initiator: "sdk" },
  ]
  currentSessionState.sessions = [sidebarSessions.items[1]]
  currentSessionState.activeSessionId = "group-ui"
  locationRef.value = "/chat/group-ui"
  await renderSidebar()
  const ids = () => [...host!.querySelectorAll("[data-session-id]")].map((node) => node.getAttribute("data-session-id"))
  expect(ids()).toEqual(["pin", "recent"])
  await act(async () => {
    groupTitleButton("BA 开发")?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  expect(ids()).toEqual(["pin", "group-ui", "recent"])
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: true }))
  expect(ids()).toEqual(["pin", "group-ui", "group-sdk", "recent", "sdk"])
  act(() => useSidebarViewStore.getState().update("user-1", { display: "flat" }))
  expect(ids()).toEqual(["pin", "group-ui", "group-sdk", "recent", "sdk"])
  expect(groupTitleButton("BA 开发")).toBeUndefined()
  act(() => useSidebarViewStore.getState().update("user-1", { display: "time", showSdk: false }))
  expect(ids()).toEqual(["pin", "group-ui", "recent"])
  expect(host!.querySelector('[aria-label="对话列表设置"] svg')).not.toBeNull()
})

it("个人助手工作空间里主助手固定排第一，其余按更新时间倒序", async () => {
  const base: import("@/agent").SessionInfo = { status: "completed", solution_id: "personal-assistant", initiator: "sdk", chat_group_id: "g1", id: "", intent: "", created_at: "", updated_at: "" }
  sidebarSessions.items = [
    { ...base, id: "worker-new", intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 新任务", biz_role_id: "worker", created_at: "2026-09-24T00:00:00Z", updated_at: "2026-09-24T00:00:00Z" },
    { ...base, id: "main", intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 我的助手", biz_role_id: "main", created_at: "2026-09-20T00:00:00Z", updated_at: "2026-09-20T00:00:00Z" },
    { ...base, id: "worker-old", intent: "personal-agent:99655a62-7ad8-490c-b9ef-68107483b942 旧任务", biz_role_id: "worker", created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z" },
  ]
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: true }))
  await renderSidebar()
  await act(async () => {
    groupTitleButton("BA 开发")?.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

  const topicIds = () => [...host!.querySelectorAll('[data-session-id]')]
    .map((node) => node.getAttribute("data-session-id"))
  expect(topicIds()).toEqual(["main", "worker-new", "worker-old"])
})

it("悬浮侧栏收回时关闭列表菜单和子菜单，重新展开不恢复旧菜单", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  const render = async (visible: boolean) => act(async () => {
    root?.render(<QueryClientProvider client={client}><UnifiedSidebar isHoverPeekOverlay isVisible={visible} /></QueryClientProvider>)
  })
  await render(true)
  await act(async () => {
    host!.querySelector('[aria-label="对话列表设置"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
  })
  expect(document.body.style.pointerEvents).not.toBe("none")
  const filter = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "会话筛选")!
  await act(async () => {
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  })
  expect(document.querySelector('[role="menuitemcheckbox"]')).not.toBeNull()
  await render(false)
  expect(document.querySelector('[role="menu"]')).toBeNull()
  await render(true)
  expect(document.querySelector('[role="menu"]')).toBeNull()
  expect(host!.querySelector('[aria-label="对话列表设置"]')).not.toBeNull()
})


it("最近对话标题行可以批量删除当前用户的会话", async () => {
  sidebarSessions.items = [{
    id: "recent", intent: "最近会话", status: "completed", solution_id: "general_chat",
    created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z",
  }]
  await renderSidebar()
  const toggle = [...host!.querySelectorAll("button")].find((button) => button.textContent === "批量删除")
  expect(toggle).toBeTruthy()
  expect(host!.textContent).toContain("最近对话")
  await act(async () => { toggle!.click() })
  expect([...host!.querySelectorAll("button")].some((button) => button.textContent === "取消")).toBe(true)
  expect([...host!.querySelectorAll("button")].some((button) => button.textContent === "全选")).toBe(true)
  expect([...host!.querySelectorAll("button")].find((button) => button.textContent === "删除所选")?.disabled).toBe(true)
  await act(async () => {
    ;[...host!.querySelectorAll("button")].find((button) => button.textContent === "全选")!.click()
  })
  expect(host!.querySelector('input[aria-label="选择这条对话"]')).not.toBeNull()
  await act(async () => {
    ;[...host!.querySelectorAll("button")].find((button) => button.textContent === "删除所选")!.click()
  })
  expect(deleteSessionEverywhere).toHaveBeenCalledWith("recent", { deleteWorkspace: false })
})

it("SDK 空文件夹沿用会话开关，普通与未知来源文件夹保持显示", async () => {
  await renderSidebar()
  expect(groupTitleButton("SDK 文件夹")).toBeUndefined()
  expect(groupTitleButton("BA 开发")).toBeDefined()
  expect(groupTitleButton("营销推广")).toBeDefined()
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: true }))
  expect(groupTitleButton("SDK 文件夹")).toBeDefined()
  act(() => useSidebarViewStore.getState().update("user-1", { showSdk: false }))
  expect(groupTitleButton("SDK 文件夹")).toBeUndefined()
})
