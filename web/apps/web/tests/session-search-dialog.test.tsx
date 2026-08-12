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

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((item) =>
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
    expect(container.textContent).toContain("输入关键词，搜索历史对话和工作区文件")
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("搜索对话和文件")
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
    const input = container.querySelector("input") as HTMLInputElement
    await act(async () => {
      setInputValue(input, "报告")
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await vi.waitFor(() => {
      expect(container.textContent).toContain("没有匹配的对话或文件")
    })
    expect(container.textContent).toContain("较早内容仍在整理")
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
    const input = container.querySelector("input") as HTMLInputElement
    await act(async () => {
      setInputValue(input, "报告")
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.searchOwnedContent).toHaveBeenCalledWith({ q: "报告", limit: 50 })
    expect(container.textContent).toContain("对话")
    expect(container.textContent).toContain("文件")
    expect(container.textContent).toContain("较早内容仍在整理")
    expect(container.textContent).toContain("请输入更具体的关键词")

    act(() => findButton(container, "季度项目报告").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith("/chat/normal-session")

    act(() => findButton(container, "合同审阅").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith(
      "/sol/acme%2Flegal-review/sess/solution-session",
    )

    act(() => findButton(container, "合同报告.docx").click())
    expect(mocks.navigate).toHaveBeenLastCalledWith(
      "/sol/acme%2Flegal-review/sess/solution-session?file=%E8%BE%93%E5%87%BA%2F%E5%90%88%E5%90%8C%E6%8A%A5%E5%91%8A.docx&name=%E5%90%88%E5%90%8C%E6%8A%A5%E5%91%8A.docx",
    )
  })
})
