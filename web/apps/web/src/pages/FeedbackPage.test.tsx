// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  detail: {
    id: "t1",
    title: "支付之后白屏",
    status: "open" as const,
    message_count: 1,
    messages: [] as unknown[],
  },
  apiFetch: vi.fn(),
  copy: vi.fn(),
}))

vi.mock("@/agent/api/client", () => ({
  apiFetch: mocks.apiFetch,
  getAuthedUrl: (path: string) => path,
}))

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  FeedbackPage,
  FeedbackThreadView,
  adminFeedbackThreadUrl,
  feedbackThreadUrl,
} from "./FeedbackPage"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.apiFetch.mockReset()
  mocks.apiFetch.mockResolvedValue(mocks.detail)
  mocks.copy.mockReset()
  mocks.copy.mockResolvedValue(undefined)
  Object.assign(navigator, { clipboard: { writeText: mocks.copy } })
  window.history.replaceState(null, "", "/feedback")
  container = document.createElement("div")
  document.body.appendChild(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
})

async function renderThread(threadId = "t1") {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <FeedbackThreadView threadId={threadId} onBack={() => undefined} />
      </QueryClientProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function findButton(label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)
}

describe("反馈的单条链接", () => {
  it("带 ?thread= 打开时直接落到这条反馈", async () => {
    // 通知里的链接就是这个形状，打开后不该先闪一下列表再跳。
    window.history.replaceState(null, "", "/feedback?thread=t1")
    mocks.apiFetch.mockImplementation(async (path: string) =>
      path === "/api/feedback" ? { items: [], unread: 0 } : mocks.detail,
    )

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackPage />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.apiFetch.mock.calls.map((call) => call[0])).toContain("/api/feedback/t1")
  })

  it("链接指向 /feedback 并带上这条反馈的 id", () => {
    expect(feedbackThreadUrl("t1")).toBe(`${window.location.origin}/feedback?thread=t1`)
  })

  it("id 会被转义，不能靠拼字符串绕出别的路径", () => {
    expect(feedbackThreadUrl("a&b")).toBe(`${window.location.origin}/feedback?thread=a%26b`)
  })

  it("详情页可以一键复制这条反馈的地址", async () => {
    await renderThread()

    await act(async () => {
      findButton("复制链接")!.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.copy).toHaveBeenCalledWith(feedbackThreadUrl("t1"))
  })

  it("管理员复制出的是运营中心链接：用户侧地址对别人的反馈会 404", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackThreadView admin threadId="t1" onBack={() => undefined} />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await act(async () => {
      findButton("复制链接")!.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.copy).toHaveBeenCalledWith(adminFeedbackThreadUrl("t1"))
    expect(adminFeedbackThreadUrl("t1")).toBe(
      `${window.location.origin}/admin?tab=feedback&thread=t1`,
    )
  })
})
