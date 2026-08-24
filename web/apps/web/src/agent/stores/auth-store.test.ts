// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://agent.ba.test/chat"}

import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getActiveQueryClient } from "../lib/auth-query-cache"

const { logoutApi, resetSessions } = vi.hoisted(() => ({
  logoutApi: vi.fn(),
  resetSessions: vi.fn(),
}))

vi.mock("../api/auth", () => ({
  getMe: vi.fn(),
  logout: logoutApi,
}))

vi.mock("../sockets/socket-state", () => ({
  agentSocket: { disconnect: vi.fn(), reconnect: vi.fn() },
}))

vi.mock("./session-store", () => ({
  useSessionStore: { getState: () => ({ reset: resetSessions }) },
}))

import { useAuthStore } from "./auth-store"

describe("logout", () => {
  let queryClient: QueryClient
  let resolveLogout: (value: { logout_url: string }) => void

  beforeEach(() => {
    document.body.innerHTML = ""
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    logoutApi.mockReset()
    logoutApi.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLogout = resolve
        }),
    )
    resetSessions.mockReset()
    useAuthStore.setState({
      token: "user-a-token",
      user: { id: "user-a", username: "user-a", avatar_url: null },
    })
  })

  it("同步清除上一用户缓存，让下一用户首次进入重新请求，同时保留启动级运行配置", async () => {
    const preferenceKey = ["user-preference", "preferred_model"] as const
    const runtimeConfigKey = ["runtime-config"] as const
    queryClient.setQueryData(preferenceKey, "user-a-model")
    queryClient.setQueryData(runtimeConfigKey, { gisMapUrl: "/map" })

    useAuthStore.getState().logout()

    expect(queryClient.getQueryData(preferenceKey)).toBeUndefined()
    expect(queryClient.getQueryData(runtimeConfigKey)).toEqual({ gisMapUrl: "/map" })

    resolveLogout({ logout_url: "" })
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())

    const userBQueryClient = getActiveQueryClient()
    expect(userBQueryClient).not.toBe(queryClient)
    expect(userBQueryClient.getQueryData(runtimeConfigKey)).toEqual({ gisMapUrl: "/map" })

    // 模拟用户 A 的任意旧 mutation 在最终清理后才执行 onSuccess。
    queryClient.setQueryData(["prod-workspace-issue", 7, 735], { title: "user-a-issue" })
    expect(userBQueryClient.getQueryData(["prod-workspace-issue", 7, 735])).toBeUndefined()

    const fetchUserBPreference = vi.fn().mockResolvedValue("user-b-model")
    const seenValues: Array<string | undefined> = []
    const observer = new QueryObserver(userBQueryClient, {
      queryKey: preferenceKey,
      queryFn: fetchUserBPreference,
      staleTime: Number.POSITIVE_INFINITY,
    })
    const unsubscribe = observer.subscribe((result) => seenValues.push(result.data))

    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe("user-b-model"))

    expect(fetchUserBPreference).toHaveBeenCalledOnce()
    expect(seenValues).not.toContain("user-a-model")
    unsubscribe()
  })

  it("退出时同步触发 app 父域 cookie 清理", async () => {
    useAuthStore.getState().logout()

    resolveLogout({ logout_url: "" })

    await vi.waitFor(() => {
      const iframe = document.querySelector("iframe")
      expect(iframe).not.toBeNull()
      expect(iframe?.getAttribute("src")).toBe("http://app.ba.test/app-auth/logout")
      expect(iframe?.getAttribute("style")).toContain("display: none")
    })
  })
})
