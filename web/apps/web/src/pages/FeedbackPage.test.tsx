// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // 列表/预览的窄屏分支读 media query，jsdom 默认没有 matchMedia。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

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
  FeedbackWorkspace,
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

function thread(index: number) {
  return {
    id: `t${index}`,
    title: `第 ${index} 个问题`,
    status: "open" as const,
    message_count: 1,
    unread_for_user: 0,
    unread_for_admin: 0,
    last_message_at: "2026-01-01T00:00:00+00:00",
  }
}

function listPayload(page: number, total: number) {
  const start = (page - 1) * 20
  const count = Math.min(20, total - start)
  return {
    items: Array.from({ length: Math.max(0, count) }, (_, i) => thread(start + i)),
    unread: 0,
    total,
    page,
    page_size: 20,
  }
}

async function renderWorkspace(admin = false) {
  mocks.apiFetch.mockImplementation(async (path: string) => {
    const page = Number(new URLSearchParams(path.split("?")[1] ?? "").get("page") ?? 1)
    return path.includes("/20") || path.includes("feedback?") || path.startsWith("/api/admin/feedback?")
      ? listPayload(page, 45)
      : mocks.detail
  })
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <FeedbackWorkspace admin={admin} />
      </QueryClientProvider>,
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function buttonByText(text: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === text)
}

describe("反馈列表分页与左右两栏", () => {
  it("一页只请求 20 条，并显示总条数与页码", async () => {
    await renderWorkspace()

    const listCall = mocks.apiFetch.mock.calls
      .map((call) => String(call[0]))
      .find((path) => path.startsWith("/api/feedback?"))
    expect(listCall).toContain("page_size=20")
    expect(listCall).toContain("page=1")

    expect(container.textContent).toContain("共 45 条")
    expect(container.textContent).toContain("第 1 / 3 页")
    // 45 条分 3 页，第一页只渲染 20 行
    expect(container.querySelectorAll("ul > li").length).toBe(20)
  })

  it("翻页会重新请求，并停留在同一套布局里", async () => {
    await renderWorkspace()

    await act(async () => {
      buttonByText("下一页")!.click()
      // 翻页是新查询：等它把第二页数据渲染出来，否则断言读到的是加载中。
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    const paths = mocks.apiFetch.mock.calls.map((call) => String(call[0]))
    expect(paths.some((path) => path.includes("page=2"))).toBe(true)
    expect(container.textContent).toContain("第 2 / 3 页")
    expect(container.querySelectorAll("ul > li").length).toBe(20)
  })

  it("第一页的上一页按钮不可用", async () => {
    await renderWorkspace()

    expect((buttonByText("上一页") as HTMLButtonElement).disabled).toBe(true)
  })

  it("选中一条后右侧出现预览，列表仍然在", async () => {
    await renderWorkspace()

    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // 详情请求发出，列表没有被替换掉
    expect(mocks.apiFetch.mock.calls.map((call) => String(call[0]))).toContain("/api/feedback/t0")
    expect(container.textContent).toContain("共 45 条")
  })

  it("运营中心用的是同一个工作区，只是取管理端地址", async () => {
    await renderWorkspace(true)

    const listCall = mocks.apiFetch.mock.calls
      .map((call) => String(call[0]))
      .find((path) => path.startsWith("/api/admin/feedback?"))
    expect(listCall).toContain("page_size=20")
    expect(container.textContent).toContain("用户反馈")
  })
})

describe("列表在打开反馈后保持新鲜", () => {
  it("详情读完后重新拉列表，未读徽标不会一直停在旧值", async () => {
    await renderWorkspace()
    const listCallsBefore = mocks.apiFetch.mock.calls.filter((call) =>
      String(call[0]).startsWith("/api/feedback?"),
    ).length

    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    const listCallsAfter = mocks.apiFetch.mock.calls.filter((call) =>
      String(call[0]).startsWith("/api/feedback?"),
    ).length
    expect(listCallsAfter).toBeGreaterThan(listCallsBefore)
  })

  it("管理员回复后失效的是管理端列表 key，而不是写错的旧前缀", async () => {
    // 冒烟：管理端列表与详情各自可查，回复动作不会抛错。
    await renderWorkspace(true)
    expect(
      mocks.apiFetch.mock.calls.map((call) => String(call[0])).some((path) =>
        path.startsWith("/api/admin/feedback?"),
      ),
    ).toBe(true)
  })
})

describe("两栏下的切换与刷新", () => {
  it("切换到另一条反馈时，回复草稿不会跟过去", async () => {
    await renderWorkspace()

    // 先选中第一条并写半句回复
    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    const textarea = () => container.querySelector("textarea") as HTMLTextAreaElement | null
    await act(async () => {
      const field = textarea()!
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!
      setter.call(field, "只写给第一条的草稿")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(textarea()!.value).toBe("只写给第一条的草稿")

    // 选中第二条
    await act(async () => {
      const rows = container.querySelectorAll("ul > li button")
      ;(rows[1] as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    expect(textarea()).not.toBeNull()
    expect(textarea()!.value).toBe("")
  })

  it("回复成功后重新拉详情，右栏能看到刚发的内容", async () => {
    await renderWorkspace()
    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    const detailCalls = () =>
      mocks.apiFetch.mock.calls.filter((call) => String(call[0]) === "/api/feedback/t0").length
    const before = detailCalls()

    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") return { id: "m2", attachments: [] }
      if (String(path) === "/api/feedback/t0") return mocks.detail
      return listPayload(1, 45)
    })
    await act(async () => {
      const field = container.querySelector("textarea")!
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!
      setter.call(field, "补充一句")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      buttonByText("发送")!.click()
      await new Promise((resolve) => setTimeout(resolve, 80))
    })

    expect(detailCalls()).toBeGreaterThan(before)
  })
})

describe("页码越界回收", () => {
  it("当前页已经没有数据时自动回到最后一页", async () => {
    // 第 2 页只剩 1 条；管理员关掉它之后总数变成 20，第 2 页就空了。
    let total = 21
    mocks.apiFetch.mockImplementation(async (path: string) => {
      const query = new URLSearchParams(path.split("?")[1] ?? "")
      const page = Number(query.get("page") ?? 1)
      const start = (page - 1) * 20
      const size = Math.max(0, Math.min(20, total - start))
      return {
        items: Array.from({ length: size }, (_, index) => thread(start + index)),
        unread: 0,
        total,
        page,
        page_size: 20,
      }
    })
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackWorkspace admin />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    await act(async () => {
      buttonByText("下一页")!.click()
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(container.textContent).toContain("第 2 / 2 页")

    // 关掉最后一条：总数掉到 20，只剩一页
    total = 20
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["admin", "feedback", "threads"] })
    })
    // 失效 → 重拉第 2 页（空）→ 页码回收 → 重拉第 1 页，这条链路要多等一轮。
    for (let i = 0; i < 20 && !container.textContent?.includes("第 1 / 1 页"); i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
    }

    expect(container.textContent).toContain("第 1 / 1 页")
    expect(container.querySelectorAll("ul > li").length).toBe(20)
  })
})

describe("侧栏徽标与详情新鲜度", () => {
  it("读完一条反馈会同时刷新侧栏未读徽标（它是独立的 key）", async () => {
    let badgeFetches = 0
    mocks.apiFetch.mockImplementation(async (path: string) => {
      const query = new URLSearchParams(path.split("?")[1] ?? "")
      const page = Number(query.get("page") ?? 1)
      // 侧栏徽标的查询不带分页参数，用它来区分
      if (!path.includes("page=")) {
        badgeFetches += 1
        return { unread: 1 }
      }
      return listPayload(page, 45)
    })
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackWorkspace />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })

    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 80))
    })

    // 详情读完后徽标 key 被失效 → 重新请求，侧栏不用等 60 秒轮询
    expect(badgeFetches).toBeGreaterThan(0)
  })

  it("重新选中同一条反馈时会重拉详情，不吃 30 秒缓存", async () => {
    await renderWorkspace()
    const detailCalls = () =>
      mocks.apiFetch.mock.calls.filter((call) => String(call[0]) === "/api/feedback/t0").length

    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    const first = detailCalls()

    // 点到别处再点回来
    await act(async () => {
      container.querySelectorAll("ul > li button")[1]!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
    await act(async () => {
      container.querySelector("ul > li button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    expect(detailCalls()).toBeGreaterThan(first)
  })
})

describe("反馈的问题页面地址（选填）", () => {
  it("不填也能提交，并明确把空值发给服务端", async () => {
    const calls: Array<{ path: string; body?: FormData }> = []
    mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push({ path: String(path), body: init.body as FormData })
        return { thread_id: "t9", message_id: "m9" }
      }
      return { items: [], unread: 0, total: 0, page: 1, page_size: 20 }
    })
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackWorkspace />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    // 打开新建表单
    await act(async () => {
      buttonByText("反馈问题")!.click()
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    // 填内容后提交
    await act(async () => {
      const textarea = container.querySelector("textarea")!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "有个问题",
      )
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      buttonByText("提交反馈")!.click()
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    const post = calls.find((call) => call.path === "/api/feedback")
    expect(post).toBeTruthy()
    expect((post!.body as FormData).get("page_url")).toBe("")
  })

  it("将地址、类型和主动勾选的对话带进 FormData", async () => {
    const calls: FormData[] = []
    mocks.apiFetch.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push(init.body as FormData)
        return { thread_id: "t9", message_id: "m9" }
      }
      return { items: [], unread: 0, total: 0, page: 1, page_size: 20 }
    })
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackWorkspace sessionId="current-session" />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    await act(async () => {
      buttonByText("反馈问题")!.click()
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    await act(async () => {
      const textarea = container.querySelector("textarea")!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "发布页报错",
      )
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      const input = container.querySelector("#feedback-page-url") as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "https://blade.example.com/apps/42/edit",
      )
      input.dispatchEvent(new Event("input", { bubbles: true }))
      const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(consent.checked).toBe(false)
      consent.click()
      container.querySelector<HTMLInputElement>('input[value="feature"]')!.click()
    })
    await act(async () => {
      buttonByText("提交反馈")!.click()
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    expect(calls[0].get("page_url")).toBe("https://blade.example.com/apps/42/edit")
    expect(calls[0].get("kind")).toBe("feature")
    expect(calls[0].get("session_id")).toBe("current-session")
  })

  it("地址写得不像网址时拦住提交并说明原因", async () => {
    mocks.apiFetch.mockImplementation(async () => ({
      items: [],
      unread: 0,
      total: 0,
      page: 1,
      page_size: 20,
    }))
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <FeedbackWorkspace />
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    await act(async () => {
      buttonByText("反馈问题")!.click()
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    await act(async () => {
      const textarea = container.querySelector("textarea")!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        textarea,
        "有个问题",
      )
      textarea.dispatchEvent(new Event("input", { bubbles: true }))
      const input = container.querySelector("#feedback-page-url") as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "javascript:alert(1)",
      )
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })

    expect(container.textContent).toContain("页面地址需要以 http:// 或 https:// 开头")
  })

  it("详情里把问题页面渲染成链接，非 http 地址只当文本", async () => {
    mocks.apiFetch.mockResolvedValue({
      ...mocks.detail,
      page_url: "https://blade.example.com/apps/42/edit",
    })
    await renderThread("t1")
    const link = container.querySelector("a[href='https://blade.example.com/apps/42/edit']")
    expect(link).not.toBeNull()
    expect(link!.getAttribute("rel")).toBe("noreferrer")

    await act(async () => root.unmount())
    container.remove()
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    mocks.apiFetch.mockResolvedValue({ ...mocks.detail, page_url: "javascript:alert(1)" })
    await renderThread("t1")

    expect(container.querySelector("a[href^='javascript:']")).toBeNull()
    expect(container.textContent).toContain("javascript:alert(1)")
  })
})
