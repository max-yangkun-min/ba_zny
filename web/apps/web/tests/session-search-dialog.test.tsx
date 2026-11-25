// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/chat" }

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  if (typeof window !== "undefined" && !window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
  }
})

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  onClose: vi.fn(),
  searchOwnedContent: vi.fn(),
}))

vi.mock("@/agent", () => ({
  sessionsApi: { searchOwnedContent: mocks.searchOwnedContent },
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: "user-1" } }),
}))

vi.mock("wouter", () => ({
  useLocation: () => ["/chat", mocks.navigate],
}))

import { SessionSearchDialog } from "../src/components/session/SessionSearchDialog"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

const normalSession = {
  id: "normal-session",
  intent: "季度项目报告",
  status: "completed" as const,
  created_at: "2026-08-01T00:00:00Z",
  updated_at: "2026-08-12T00:00:00Z",
  solution_id: "general_chat",
}

const solutionSession = {
  id: "solution-session",
  intent: "合同审阅",
  status: "completed" as const,
  created_at: "2026-08-01T00:00:00Z",
  updated_at: "2026-08-11T00:00:00Z",
  solution_id: "acme/legal-review",
}

function findButton(text: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text),
  )
  if (!button) throw new Error(`button not found: ${text}`)
  return button
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("SessionSearchDialog", () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient

  beforeEach(() => {
    mocks.navigate.mockReset()
    mocks.onClose.mockReset()
    mocks.searchOwnedContent.mockReset()
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    })
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })

  it("does not request an empty query", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionSearchDialog open onClose={mocks.onClose} />
        </QueryClientProvider>,
      )
    })

    expect(mocks.searchOwnedContent).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain("输入关键词，搜索历史对话和工作区文件")
    expect(document.body.querySelector("input")?.getAttribute("placeholder")).toBe("搜索对话和文件")
  })

  it("searches only after IME commits a single character", async () => {
    mocks.searchOwnedContent.mockResolvedValue({
      items: [{ type: "conversation", session: normalSession, snippet: "黄河笔记", matched: "content" }],
      truncated: false,
      indexing: false,
    })
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionSearchDialog open onClose={mocks.onClose} />
        </QueryClientProvider>,
      )
    })
    const input = document.body.querySelector("input") as HTMLInputElement
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
      setInputValue(input, "h")
    })
    await act(async () => setInputValue(input, "hl"))
    expect(input.value).toBe("hl")
    expect(mocks.searchOwnedContent).not.toHaveBeenCalled()

    await act(async () => {
      setInputValue(input, "黄")
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "黄" }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.searchOwnedContent).toHaveBeenCalledExactlyOnceWith({ q: "黄", limit: 50 }, { signal: expect.any(AbortSignal) })
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(normalSession.intent)
    })

    // Starting another IME composition keeps the committed results visible without querying mid-composition.
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
      setInputValue(input, "黄h")
    })
    expect(mocks.searchOwnedContent).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain(normalSession.intent)
    expect(document.body.textContent).not.toContain("输入关键词，搜索历史对话和工作区文件")

    await act(async () => {
      setInputValue(input, "黄河")
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "河" }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.searchOwnedContent).toHaveBeenLastCalledWith({ q: "黄河", limit: 50 }, { signal: expect.any(AbortSignal) })
  })

  it("refreshes cached results before showing them after a session is deleted", async () => {
    queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 30_000 } })
    queryClient.setQueryData(["global-search", "user-1", "报告"], {
      items: [{ type: "conversation", session: normalSession, matched: "title" }],
      truncated: false,
      indexing: false,
    })
    let finishSearch!: (result: unknown) => void
    const pendingSearch = new Promise((resolve) => {
      finishSearch = resolve
    })
    mocks.searchOwnedContent.mockReturnValue(pendingSearch)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionSearchDialog open onClose={mocks.onClose} />
        </QueryClientProvider>,
      )
    })
    const input = document.body.querySelector("input") as HTMLInputElement
    await act(async () => setInputValue(input, "报告"))
    expect(mocks.searchOwnedContent).toHaveBeenCalledExactlyOnceWith({ q: "报告", limit: 50 }, { signal: expect.any(AbortSignal) })
    expect(document.body.textContent).not.toContain(normalSession.intent)

    await act(async () => {
      finishSearch({ items: [], truncated: false, indexing: false })
      await pendingSearch
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("没有匹配的对话或文件")
    })
  })

  it("cancels queries on keyword change, close and unmount", async () => {
    const signals = new Map<string, AbortSignal>()
    mocks.searchOwnedContent.mockImplementation(({ q }, { signal }) => {
      signals.set(q, signal)
      if (q === "新词") return Promise.resolve({ items: [], truncated: false, indexing: true })
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    })
    const render = (open: boolean, mounted = true) => act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        {mounted && <SessionSearchDialog open={open} onClose={mocks.onClose} />}
      </QueryClientProvider>,
    ))
    const enter = (value: string) => act(async () => {
      setInputValue(document.body.querySelector("input")!, value)
    })
    await render(true)
    await enter("旧词")
    expect(signals.get("旧词")?.aborted).toBe(false)
    await enter("新词")
    expect(signals.get("旧词")?.aborted).toBe(true)
    await vi.waitFor(() => expect(document.body.textContent).toContain("较早内容仍在整理"))
    expect(document.body.textContent).not.toContain("搜索失败")
    await enter("关闭")
    expect(signals.get("关闭")?.aborted).toBe(false)
    await render(false)
    expect(signals.get("关闭")?.aborted).toBe(true)
    await render(true)
    await enter("卸载")
    expect(signals.get("卸载")?.aborted).toBe(false)
    await render(true, false)
    expect(signals.get("卸载")?.aborted).toBe(true)
  })

  it("keeps the indexing notice when no results are ready yet", async () => {
    mocks.searchOwnedContent.mockResolvedValue({
      items: [],
      truncated: false,
      indexing: true,
    })

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionSearchDialog open onClose={mocks.onClose} />
        </QueryClientProvider>,
      )
    })
    const input = document.body.querySelector("input") as HTMLInputElement
    await act(async () => {
      setInputValue(input, "报告")
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("没有匹配的对话或文件")
    })
    expect(document.body.textContent).toContain("较早内容仍在整理")
  })

  it("groups results and routes ordinary, Solution, and file results correctly", async () => {
    mocks.searchOwnedContent.mockResolvedValue({
      items: [
        {
          type: "conversation",
          session: normalSession,
          snippet: "报告已经整理完成",
          matched: "content",
        },
        {
          type: "conversation",
          session: solutionSession,
          snippet: "合同风险已标注",
          matched: "title",
        },
        {
          type: "file",
          session: solutionSession,
          path: "输出/合同报告.docx",
          name: "合同报告.docx",
          snippet: "输出/合同报告.docx",
          matched: "name",
        },
      ],
      truncated: true,
      indexing: true,
    })

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SessionSearchDialog open onClose={mocks.onClose} />
        </QueryClientProvider>,
      )
    })
    const input = document.body.querySelector("input") as HTMLInputElement
    await act(async () => {
      setInputValue(input, "报告")
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.searchOwnedContent).toHaveBeenCalledWith({ q: "报告", limit: 50 }, { signal: expect.any(AbortSignal) })
    expect(document.body.textContent).toContain("对话")
    expect(document.body.textContent).toContain("文件")
    expect(document.body.textContent).toContain("较早内容仍在整理")
    expect(document.body.textContent).toContain("请输入更具体的关键词")

    act(() => findButton("季度项目报告").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith("/chat/normal-session")

    act(() => findButton("合同审阅").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith(
      "/sol/acme%2Flegal-review/sess/solution-session",
    )

    act(() => findButton("合同报告.docx").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith(
      "/sol/acme%2Flegal-review/sess/solution-session?file=%E8%BE%93%E5%87%BA%2F%E5%90%88%E5%90%8C%E6%8A%A5%E5%91%8A.docx&name=%E5%90%88%E5%90%8C%E6%8A%A5%E5%91%8A.docx",
    )
  })
})
