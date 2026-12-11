// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.hoisted(() => {
  if (typeof window !== "undefined" && !window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList
  }
})

import { KnowledgeBasesContent } from "./KnowledgeBasesPage"

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  userId: "alice" as string | undefined,
  mine: [] as Array<Record<string, unknown>>,
  market: [] as Array<Record<string, unknown>>,
  install: vi.fn(),
}))

vi.mock("@/agent/hooks/use-registry", () => ({
  useKnowledgeBases: () => ({
    data: mocks.mine,
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/agent/api/registry", () => ({
  knowledgeApi: {
    listMarket: () => Promise.resolve(mocks.market),
    install: (id: number) => mocks.install(id),
  },
}))
vi.mock("@/agent/stores/auth-store", () => ({
  useAuthStore: (select: (state: { user: { id: string } | null }) => unknown) =>
    select({ user: mocks.userId ? { id: mocks.userId } : null }),
}))
vi.mock("wouter", () => ({ useLocation: () => ["/knowledge", mocks.navigate] }))

let container: HTMLElement
let root: ReturnType<typeof createRoot>
let queryClient: QueryClient

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  mocks.navigate.mockClear()
  mocks.install.mockReset().mockResolvedValue({})
  mocks.userId = "alice"
  mocks.mine = []
  mocks.market = []
  localStorage.clear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
  vi.unstubAllGlobals()
})

function renderPage() {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <KnowledgeBasesContent />
      </QueryClientProvider>,
    )
  })
}

function card(name: string): HTMLElement {
  const found = [...container.querySelectorAll("article")].find((element) => element.textContent?.includes(name))
  if (!found) throw new Error(`missing card ${name}`)
  return found
}

function click(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
}

it("创建者点卡片进入自己的库，非创建者和无主库按文档权限分流", () => {
  mocks.mine = [
    { id: 1, name: "Own", owner_user_id: "34f544ca2867", can_open_documents: true, installed: false },
    { id: 2, name: "Other", owner_user_id: "aaaaaaaaaaaa", can_open_documents: false, installed: true },
    { id: 3, name: "Open", owner_user_id: null, installed: false },
  ]
  renderPage()

  click(card("Own"))
  expect(mocks.navigate).toHaveBeenLastCalledWith("/knowledge/1")

  click(card("Other"))
  expect(mocks.navigate).toHaveBeenLastCalledWith("/chat?library=2&library_name=Other")
  expect(mocks.navigate).not.toHaveBeenCalledWith("/knowledge/2")

  click(card("Open"))
  expect(mocks.navigate).toHaveBeenLastCalledWith("/knowledge/3")
})

it("有主库没有创建者标记时去对话，不用 BA 用户 id 硬比", () => {
  mocks.userId = "c29ea100-0cc2-4763-8250-93218c51cf76"
  mocks.mine = [{ id: 9, name: "Hex", owner_user_id: "34f544ca2867", installed: false }]
  renderPage()
  click(card("Hex"))
  expect(mocks.navigate).toHaveBeenCalledTimes(1)
  expect(mocks.navigate).toHaveBeenCalledWith("/chat?library=9&library_name=Hex")
  expect(mocks.navigate).not.toHaveBeenCalledWith("/knowledge/9")
})

it("创建者点「管理与提问」仍去对话，不连带进入文档", () => {
  mocks.mine = [{ id: 1, name: "Own", owner_user_id: "34f544ca2867", can_open_documents: true, installed: false }]
  renderPage()
  const ask = [...card("Own").querySelectorAll("button")].find((button) => button.textContent?.includes("管理与提问"))
  if (!ask) throw new Error("missing ask button")
  click(ask)
  expect(mocks.navigate).toHaveBeenCalledTimes(1)
  expect(mocks.navigate).toHaveBeenCalledWith("/chat?library=1&library_name=Own")
})
