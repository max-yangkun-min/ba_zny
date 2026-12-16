// @vitest-environment jsdom

import { act } from "react"
import { EMBED_AUTH_RETRY_MS } from "./embed-auth-wait"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  hydrateFromCookie: vi.fn(),
  hydratePersistentDefault: vi.fn(),
  releaseSocketConnection: vi.fn(),
  prefetchQuery: vi.fn(),
  getUserProfile: vi.fn(),
  user: null as { id: string } | null,
}))

vi.mock("@/agent", () => ({
  useAuthStore: {
    getState: () => ({ hydrateFromCookie: mocks.hydrateFromCookie, user: mocks.user }),
  },
  userProfileApi: { getUserProfile: mocks.getUserProfile },
}))
vi.mock("@/agent/sockets/startup-connection-gate", () => ({
  releaseSocketConnection: mocks.releaseSocketConnection,
}))
vi.mock("@/agent/lib/auth-query-cache", () => ({
  getActiveQueryClient: () => ({ prefetchQuery: mocks.prefetchQuery }),
}))
vi.mock("@/stores/config-store", () => ({
  useConfigStore: { getState: () => ({ hydratePersistentDefault: mocks.hydratePersistentDefault }) },
}))

let container: HTMLDivElement
let root: Root

async function loadBootstrap() {
  vi.resetModules()
  return import("./bootstrap-app")
}

function renderReadyProbe(useAppReady: () => boolean) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  const Probe = () => <span>{useAppReady() ? "ready" : "waiting"}</span>
  act(() => {
    root.render(<Probe />)
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.user = null
  mocks.hydrateFromCookie.mockResolvedValue(undefined)
  mocks.prefetchQuery.mockResolvedValue(undefined)
  mocks.getUserProfile.mockResolvedValue({
    work_identity: [],
    primary_goal: [],
    coding_experience: null,
    result_preference: null,
    response_effort: 5,
    onboarding_handled: true,
    updated_at: null,
  })
  mocks.hydratePersistentDefault.mockResolvedValue(undefined)
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

describe("启动协调", () => {
  it("不等待前端配置：身份一确认就放行连接并进入就绪", async () => {
    let finishHydration: (() => void) | null = null
    mocks.hydrateFromCookie.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishHydration = resolve
        }),
    )
    mocks.user = { id: "user-1" }

    const { startAppBootstrap, useAppReady } = await loadBootstrap()
    renderReadyProbe(useAppReady)

    await act(async () => {
      startAppBootstrap()
    })

    expect(mocks.hydrateFromCookie).toHaveBeenCalledTimes(1)
    expect(mocks.releaseSocketConnection).not.toHaveBeenCalled()
    expect(container.textContent).toBe("waiting")

    await act(async () => {
      finishHydration?.()
      await Promise.resolve()
    })

    expect(mocks.releaseSocketConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe("ready")
    expect(mocks.hydratePersistentDefault).toHaveBeenCalledTimes(1)
  })

  it("偏好请求挂着不返回也不挡就绪", async () => {
    const pending = new Promise<never>(() => {})
    mocks.hydratePersistentDefault.mockImplementation(() => pending)
    mocks.user = { id: "user-1" }

    const { startAppBootstrap, useAppReady } = await loadBootstrap()
    renderReadyProbe(useAppReady)

    await act(async () => {
      startAppBootstrap()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.hydratePersistentDefault).toHaveBeenCalledTimes(1)
    expect(mocks.releaseSocketConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe("ready")
  })

  it("预取结果能被资料门禁直接复用（同 key 同 queryFn，不会二次取数）", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query")
    const { userProfileQueryOptions } = await import("@/components/profile/user-profile-query")
    const { UserProfileGate } = await import("@/components/profile/UserProfileOnboarding")

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.user = { id: "user-1" }

    const { startAppBootstrap } = await loadBootstrap()
    mocks.prefetchQuery.mockImplementation((options: unknown) =>
      queryClient.prefetchQuery(options as never),
    )

    await act(async () => {
      startAppBootstrap()
      await Promise.resolve()
    })

    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <UserProfileGate userId="user-1" productName="Blade AI">
            门禁已放行
          </UserProfileGate>
        </QueryClientProvider>,
      )
    })

    expect(container.textContent).toBe("门禁已放行")
    expect(mocks.getUserProfile).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryCache().findAll()).toHaveLength(1)
    expect(queryClient.getQueryCache().findAll()[0].queryKey).toEqual(
      userProfileQueryOptions("user-1").queryKey,
    )
  })

  it("没有身份时不取用户数据，也不发偏好请求", async () => {
    mocks.user = null
    const { startAppBootstrap, useAppReady } = await loadBootstrap()
    renderReadyProbe(useAppReady)

    await act(async () => {
      startAppBootstrap()
      await Promise.resolve()
    })

    expect(container.textContent).toBe("ready")
    expect(mocks.prefetchQuery).not.toHaveBeenCalled()
    expect(mocks.hydratePersistentDefault).not.toHaveBeenCalled()
  })

  it("身份确认失败也必须放行，不能把应用卡在等待态", async () => {
    mocks.hydrateFromCookie.mockRejectedValue(new Error("network down"))
    const { startAppBootstrap, useAppReady } = await loadBootstrap()
    renderReadyProbe(useAppReady)

    await act(async () => {
      startAppBootstrap()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.releaseSocketConnection).toHaveBeenCalledTimes(1)
    expect(container.textContent).toBe("ready")
  })

  it("嵌在父页面里认不到人就继续等，认到后再放行", async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, "", "/?iframe=1")
    mocks.hydrateFromCookie.mockImplementation(async () => {
      if (mocks.hydrateFromCookie.mock.calls.length >= 2) mocks.user = { id: "user-1" }
    })
    try {
      const { startAppBootstrap, useAppReady } = await loadBootstrap()
      renderReadyProbe(useAppReady)
      await act(async () => {
        startAppBootstrap()
        await Promise.resolve()
      })
      expect(container.textContent).toBe("waiting")
      expect(mocks.releaseSocketConnection).not.toHaveBeenCalled()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(EMBED_AUTH_RETRY_MS)
      })
      expect(mocks.hydrateFromCookie).toHaveBeenCalledTimes(2)
      expect(container.textContent).toBe("ready")
      expect(mocks.releaseSocketConnection).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      window.history.replaceState(null, "", "/")
    }
  })

  it("重复调用只启动一次（StrictMode 双挂载）", async () => {
    const { startAppBootstrap } = await loadBootstrap()

    await act(async () => {
      startAppBootstrap()
      startAppBootstrap()
      await Promise.resolve()
    })

    expect(mocks.hydrateFromCookie).toHaveBeenCalledTimes(1)
    expect(mocks.releaseSocketConnection).toHaveBeenCalledTimes(1)
  })
})
