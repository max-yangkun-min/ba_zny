// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 分组行上的「新建会话」：点一下要在这个分组下开一个会话、把用户送进这个新会话，
 * 而不是把他丢到分组详情页自己找输入框。
 */

// use-create-session 的依赖链会读系统主题偏好，jsdom 里没有 matchMedia。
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
    selector({
      sessions: [],
      patchSession: vi.fn(),
      pinSession: vi.fn(),
      deleteSession: vi.fn(),
    }),
  sessionsApi: {
    listSessionsPaginated: async () => ({ items: [], total: 0 }),
  },
  chatGroupsApi: { listChatGroups: async () => groups },
  chatGroupSidebarSessionsQueryKey: (groupId: string) => ["chat-group-sessions", groupId],
  reconcileSidebarSessionPage: (page: unknown) => page,
}))

vi.mock("../home/use-create-session", () => ({ createSessionInGroupAndEnter }))

vi.mock("@/lib/nav-tabs", () => ({ useNavEntries: () => [] }))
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
vi.mock("../session/session-list-utils", () => ({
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
        <UnifiedSidebar variant="home" />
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
    (button) => button.getAttribute("aria-label") === `在分组 ${name} 中新建会话`,
  )
}

function groupExpanded(name: string): string | null {
  const arrow = [...document.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.endsWith(`分组 ${name}`),
  )
  return arrow?.getAttribute("aria-expanded") ?? null
}

async function clickNewSession(name: string) {
  await act(async () => {
    newSessionButton(name)?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await Promise.resolve()
  })
}

describe("侧栏分组行新建会话", () => {
  it("在该分组下建会话并进入它", async () => {
    await renderSidebar()

    await clickNewSession("BA 开发")

    // 建会话落到点的那一行所属的分组，不是别的分组
    expect(createSessionInGroupAndEnter).toHaveBeenCalledWith("g1", expect.any(Function))
    expect(navigate).toHaveBeenCalledWith("/chat/s-new")
    // 「新建会话」不是"去分组管理页"
    expect(navigate).not.toHaveBeenCalledWith("/chat/groups/g1")
    // 不动用户在侧栏里的展开偏好
    expect(groupExpanded("BA 开发")).toBe("false")
  })

  it("建会话失败时不进任何页面，用户可以再点一次", async () => {
    createSessionInGroupAndEnter.mockRejectedValue(new Error("boom"))
    await renderSidebar()

    await clickNewSession("BA 开发")

    expect(navigate).not.toHaveBeenCalled()
    expect(newSessionButton("BA 开发")?.hasAttribute("disabled")).toBe(false)
  })

  it("一次只放一行出去：建会话期间其它分组的按钮一起禁用", async () => {
    // tsconfig 的 lib 还没到 es2024，拿不到 Promise.withResolvers。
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

    // 请求还没回来时点第二行：不能再建一个空会话，也不能抢着导航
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
