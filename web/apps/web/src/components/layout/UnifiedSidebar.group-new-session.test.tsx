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
const locationRef = vi.hoisted(() => ({ value: "/chat" }))
const listSessions = vi.hoisted(() => vi.fn(async () => ({ items: [], total: 0 })))
const createAnonymous = vi.hoisted(() => vi.fn(() => new Promise(() => {})))
const createSessionInGroupAndEnter = vi.hoisted(() =>
  vi.fn(async (_groupId: string, enter: (sessionId: string) => void) => {
    enter("s-new")
  }),
)

vi.mock("wouter", () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useLocation: () => [locationRef.value, navigate],
}))

const groups = [
  { id: "g1", name: "BA 开发", session_count: 4 },
  { id: "g2", name: "营销推广", session_count: 1 },
]

vi.mock("@/agent", () => ({
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) =>
    selector({ user: { id: "user-1" } }),
  useSessionStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ activeSessionId: null }),
  useSessionDetail: () => undefined,
  findCachedSession: () => undefined,
  patchSessionCaches: vi.fn(),
  pinSessionEverywhere: vi.fn(),
  deleteSessionEverywhere: vi.fn(),
  sessionsApi: {
    listSessionsPaginated: listSessions,
    createSessionWithRequest: createAnonymous,
  },
  chatGroupsApi: { listChatGroups: async () => groups },
  reconcileSidebarSessionPage: (page: unknown) => page,
}))

vi.mock("../home/use-create-session", () => ({ createSessionInGroupAndEnter }))

vi.mock("@/hooks/use-nav-entries", () => ({ useNavEntries: () => [] }))
vi.mock("react-intersection-observer", () => ({
  useInView: () => ({ ref: vi.fn(), inView: false }),
}))
vi.mock("../session/useSessionImport", () => ({ useSessionImport: () => ({}) }))
vi.mock("../session/SessionSearchDialog", () => ({ SessionSearchDialog: () => null }))
vi.mock("../layout/SidebarBrandMark", () => ({ SidebarBrandMark: () => null }))
vi.mock("../layout/SidebarUserFooter", () => ({ SidebarUserFooter: () => null }))
vi.mock("../home/HomeSessionItem", () => ({ HomeSessionItem: () => null }))
vi.mock("../layout/BrandLogos", () => ({ BrandLogos: () => null }))
vi.mock("../chat-groups/create-chat-group", () => ({ CreateChatGroupDialog: () => null }))
vi.mock("../session/session-list-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session/session-list-utils")>()),
  filterSessionsBySelectedSolution: (sessions: unknown[]) => sessions,
  groupSessionsByTime: () => [],
  withCurrentSession: (sessions: unknown[]) => sessions,
}))

import { UnifiedSidebar } from "./UnifiedSidebar"

let root: Root | null = null
let host: HTMLDivElement | null = null

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  locationRef.value = "/chat"
  navigate.mockClear()
  listSessions.mockReset().mockResolvedValue({ items: [], total: 0 })
  createSessionInGroupAndEnter.mockReset()
  createSessionInGroupAndEnter.mockImplementation(async (_groupId, enter) => {
    enter("s-new")
  })
  window.localStorage.clear()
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

function newSessionButton(name: string) {
  return [...document.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === `在工作空间 ${name} 中新建会话`,
  )
}

function groupExpanded(name: string): string | null {
  const arrow = [...document.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.endsWith(`工作空间 ${name}`),
  )
  return arrow?.getAttribute("aria-expanded") ?? null
}

async function clickNewSession(name: string) {
  await act(async () => {
    newSessionButton(name)?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await Promise.resolve()
  })
}

describe("侧栏工作空间行新建会话", () => {
  it("历史和展开工作空间加载失败后可点击重试恢复", async () => {
    listSessions.mockRejectedValue({ status: 403 })
    const element = await renderSidebar()
    await act(async () => {
      element.querySelector<HTMLButtonElement>('[aria-label="展开工作空间 BA 开发"]')!.click()
    })
    await act(async () => {
      await vi.waitFor(() => expect([...element.querySelectorAll("button")].filter((button) => button.textContent === "重试")).toHaveLength(2))
    })
    listSessions.mockResolvedValue({ items: [], total: 0 })
    await act(async () => {
      for (const button of element.querySelectorAll("button")) {
        if (button.textContent === "重试") button.click()
      }
    })
    await act(async () => {
      await vi.waitFor(() => expect(element.textContent).not.toContain("加载失败"))
    })
  })

  it("在该工作空间下建会话并进入它", async () => {
    await renderSidebar()

    await clickNewSession("BA 开发")

    expect(createSessionInGroupAndEnter).toHaveBeenCalledWith("g1", expect.any(Function))
    expect(navigate).toHaveBeenCalledWith("/chat/s-new")
    expect(navigate).not.toHaveBeenCalledWith("/chat/groups/g1")
    expect(groupExpanded("BA 开发")).toBe("false")
  })

  it("建会话失败时不进任何页面，用户可以再点一次", async () => {
    createSessionInGroupAndEnter.mockRejectedValue(new Error("boom"))
    await renderSidebar()

    await clickNewSession("BA 开发")

    expect(navigate).not.toHaveBeenCalled()
    expect(newSessionButton("BA 开发")?.hasAttribute("disabled")).toBe(false)
  })

  it("一次只放一行出去：建会话期间其它工作空间的按钮一起禁用", async () => {
    let finishCreate: (() => void) | undefined
    createSessionInGroupAndEnter.mockImplementation(async (_groupId, enter) => {
      await new Promise<void>((resolve) => {
        finishCreate = () => {
          enter("s-new")
          resolve()
        }
      })
    })
    await renderSidebar()

    await clickNewSession("BA 开发")
    expect(createSessionInGroupAndEnter).toHaveBeenCalledTimes(1)

    await clickNewSession("营销推广")
    expect(createSessionInGroupAndEnter).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()
    expect(newSessionButton("营销推广")?.hasAttribute("disabled")).toBe(true)

    await act(async () => {
      finishCreate?.()
      await Promise.resolve()
    })

    expect(navigate).toHaveBeenCalledWith("/chat/s-new")
    expect(newSessionButton("营销推广")?.hasAttribute("disabled")).toBe(false)
  })
})


it("从新建对话下拉发起匿名对话", async () => {
  await renderSidebar()
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="新建对话选项"]')
  expect(trigger).not.toBeNull()
  await act(async () => trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.some((item) => item.textContent?.trim() === "新建对话")).toBe(true)
  const anonymous = items.find((item) => item.textContent?.includes("新建匿名对话"))
  expect(anonymous?.textContent).toContain("不进入历史列表")
  await act(async () => anonymous?.click())
  expect(createAnonymous).toHaveBeenCalledExactlyOnceWith({ anonymous: true })
  expect(navigate).not.toHaveBeenCalled()
})
