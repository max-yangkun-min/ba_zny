// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  notice: { enabled: false, title: "", body: "", notice_id: "" },
  userId: "u1" as string | null,
  stored: null as string | null,
  setUserPreference: vi.fn(),
  getUserPreference: vi.fn(async () => mocks.stored),
}))

vi.mock("@/agent", () => ({
  useRuntimeFeaturesStore: (selector: (state: { siteNotice: typeof mocks.notice }) => unknown) =>
    selector({ siteNotice: mocks.notice }),
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) =>
    selector({ user: mocks.userId ? { id: mocks.userId } : null }),
  userPreferencesApi: {
    getUserPreference: mocks.getUserPreference,
    setUserPreference: mocks.setUserPreference,
  },
}))

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { SITE_NOTICE_DISMISSED_KEY, useSiteNotice } from "./use-site-notice"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

function Probe() {
  const view = useSiteNotice()
  return <span>{view ? `${view.title}|${view.body}` : "hidden"}</span>
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.notice = { enabled: false, title: "", body: "", notice_id: "" }
  mocks.userId = "u1"
  mocks.stored = null
  mocks.setUserPreference.mockReset()
  mocks.setUserPreference.mockResolvedValue(undefined)
  mocks.getUserPreference.mockClear()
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

async function settle() {
  // 用户偏好的读取在首个渲染之后才发出来；等它落定，否则断言会看到"还没读到"。
  for (let i = 0; i < 6 && mocks.getUserPreference.mock.calls.length === 0; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    )
  })
  await settle()
}

describe("useSiteNotice", () => {
  it("管理员没开通知时不展示，也不去读用户偏好", async () => {
    await render()

    expect(container.textContent).toBe("hidden")
    expect(mocks.getUserPreference).not.toHaveBeenCalled()
  })

  it("展示已开启的通知", async () => {
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }

    await render()

    expect(container.textContent).toBe("维护|周五停机")
    expect(mocks.getUserPreference).toHaveBeenCalledTimes(1)
  })

  it("只有正文、没有标题时照常展示", async () => {
    mocks.notice = { enabled: true, title: "", body: "只有正文", notice_id: "n1" }

    await render()

    expect(container.textContent).toBe("|只有正文")
  })

  it("用户已经关过这条通知就不再展示", async () => {
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }
    mocks.stored = "n1"

    await render()

    expect(container.textContent).toBe("hidden")
  })

  it("通知标识换了（管理员改了内容），之前关过的用户会重新看到", async () => {
    mocks.notice = { enabled: true, title: "维护", body: "改期了", notice_id: "n2" }
    mocks.stored = "n1"

    await render()

    expect(container.textContent).toBe("维护|改期了")
  })

  it("关掉通知时写入当前通知标识，并立刻从首页拿掉", async () => {
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n3" }

    await render()
    const view = getSiteNoticeView()
    await act(async () => {
      view.dismiss()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.setUserPreference).toHaveBeenCalledWith(SITE_NOTICE_DISMISSED_KEY, "n3")
    expect(container.textContent).toBe("hidden")
  })

  it("还没读到用户偏好时不展示，避免关过的用户先闪一下", async () => {
    let resolveStored: ((value: string | null) => void) | null = null
    mocks.getUserPreference.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { resolveStored = resolve }),
    )
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toBe("hidden")

    await act(async () => {
      resolveStored!("n1")
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toBe("hidden")
  })

  it("读用户偏好失败时照常展示", async () => {
    mocks.getUserPreference.mockRejectedValueOnce(new Error("boom"))
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }

    await render()

    expect(container.textContent).toBe("维护|周五停机")
  })

  it("没登录时不展示", async () => {
    mocks.notice = { enabled: true, title: "维护", body: "周五停机", notice_id: "n1" }
    mocks.userId = null

    await render()

    expect(container.textContent).toBe("hidden")
  })
})

/** 拿到当前 hook 返回值：Probe 不暴露 dismiss，这里另挂一个只做捕获的组件。 */
function getSiteNoticeView() {
  const captured: { value: ReturnType<typeof useSiteNotice> } = { value: null }
  function Capture() {
    captured.value = useSiteNotice()
    return null
  }
  const holder = document.createElement("div")
  const captureRoot = createRoot(holder)
  act(() => {
    captureRoot.render(
      <QueryClientProvider client={queryClient}>
        <Capture />
      </QueryClientProvider>,
    )
  })
  act(() => captureRoot.unmount())
  return captured.value!
}
