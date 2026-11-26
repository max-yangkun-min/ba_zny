// @vitest-environment jsdom

import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getActiveQueryClient } from "../lib/auth-query-cache"

const { getMeApi, logoutApi, resetSessions, disconnectMachine, connectMachine } = vi.hoisted(() => ({
  getMeApi: vi.fn(),
  logoutApi: vi.fn(),
  resetSessions: vi.fn(),
  disconnectMachine: vi.fn(),
  connectMachine: vi.fn(),
}))

vi.mock("../api/auth", () => ({
  getMe: getMeApi,
  logout: logoutApi,
}))

vi.mock("../sockets/socket-state", () => ({
  agentSocket: { disconnect: vi.fn(), reconnect: vi.fn() },
}))

vi.mock("./session-store", () => ({
  useSessionStore: { getState: () => ({ reset: resetSessions }) },
}))

vi.mock("../lib/desktop-bridge", () => ({
  connectMachineAfterAuth: connectMachine,
  disconnectMachineForAuth: disconnectMachine,
}))

import { useAuthStore } from "./auth-store"

describe("logout", () => {
  let queryClient: QueryClient
  let resolveLogout: (value: { logout_url: string }) => void

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    window.history.replaceState(null, "", "/")
  })

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    logoutApi.mockReset()
    getMeApi.mockReset()
    disconnectMachine.mockReset()
    connectMachine.mockReset().mockResolvedValue(undefined)
    disconnectMachine.mockResolvedValue(undefined)
    logoutApi.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLogout = resolve
        }),
    )
    resetSessions.mockReset()
    useAuthStore.setState({
      loggingOut: false,
      socketAuthToken: null,
      token: "user-a-token",
      user: { id: "user-a", username: "user-a", avatar_url: null },
    })
  })

  it("确认登录过期后清理身份、会话和缓存并停在登录页", () => {
    queryClient.setQueryData(["private"], "old")
    useAuthStore.getState().endBrowserLogin("expired")
    expect(useAuthStore.getState().user).toBeNull()
    expect(useAuthStore.getState().token).toBeNull()
    expect(resetSessions).toHaveBeenCalledOnce()
    expect(getActiveQueryClient()).not.toBe(queryClient)
    expect(queryClient.getQueryData(["private"])).toBeUndefined()
    expect(window.location.pathname + window.location.search).toBe("/login?logged_out=1")
    expect(logoutApi).not.toHaveBeenCalled()
  })

  it("换号后释放旧页面并从共享 Cookie 重新加载身份", async () => {
    const replace = vi.fn()
    vi.stubGlobal("window", { location: { replace, search: "" }, history: window.history })
    queryClient.setQueryData(["private"], "A")
    useAuthStore.getState().endBrowserLogin("changed")
    expect(useAuthStore.getState().user).toBeNull()
    expect(resetSessions).toHaveBeenCalledOnce()
    expect(queryClient.getQueryData(["private"])).toBeUndefined()
    expect(getActiveQueryClient()).not.toBe(queryClient)
    expect(replace).toHaveBeenCalledWith("/")
    expect(logoutApi).not.toHaveBeenCalled()
    getMeApi.mockResolvedValue({ id: "user-b", username: "B", avatar_url: null, token: "token-b" })
    await useAuthStore.getState().hydrateFromCookie()
    expect(useAuthStore.getState().user?.id).toBe("user-b")
  })

  it("同步清除上一用户缓存，让下一用户首次进入重新请求，同时保留启动级运行配置", async () => {
    const preferenceKey = ["user-preference", "preferred_model"] as const
    const runtimeConfigKey = ["runtime-config"] as const
    queryClient.setQueryData(preferenceKey, "user-a-model")
    queryClient.setQueryData(runtimeConfigKey, { gisMapUrl: "/map" })

    const previousEpoch = useAuthStore.getState().authEpoch
    useAuthStore.getState().logout()

    expect(useAuthStore.getState().loggingOut).toBe(true)
    expect(useAuthStore.getState().authEpoch).toBe(previousEpoch + 1)

    expect(queryClient.getQueryData(preferenceKey)).toBeUndefined()
    expect(queryClient.getQueryData(runtimeConfigKey)).toEqual({ gisMapUrl: "/map" })

    await vi.waitFor(() => expect(logoutApi).toHaveBeenCalledOnce())
    resolveLogout({ logout_url: "" })
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect(useAuthStore.getState().loggingOut).toBe(false)

    const userBQueryClient = getActiveQueryClient()
    expect(userBQueryClient).not.toBe(queryClient)
    expect(userBQueryClient.getQueryData(runtimeConfigKey)).toEqual({ gisMapUrl: "/map" })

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

  it.each(["checkAuth", "hydrateFromCookie"] as const)("%s 在身份验证成功但未返回凭据时保留已验证的 token", async (action) => {
    getMeApi.mockResolvedValue({ token: null, id: "user-a", username: "user-a", avatar_url: null })

    await useAuthStore.getState()[action]()

    expect(useAuthStore.getState().token).toBe("user-a-token")
    expect(useAuthStore.getState().user?.id).toBe("user-a")
  })

  it("登出后迟到的身份检查不能恢复旧账号", async () => {
    let resolveMe: (value: unknown) => void
    getMeApi.mockImplementation(() => new Promise((resolve) => { resolveMe = resolve }))
    const checking = useAuthStore.getState().checkAuth()

    useAuthStore.getState().logout()
    resolveMe!({ token: "user-a-token", id: "user-a", username: "user-a", avatar_url: null })
    await checking

    expect(useAuthStore.getState().loggingOut).toBe(true)
    resolveLogout({ logout_url: "" })
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect(useAuthStore.getState().token).toBeNull()
  })

  it("服务端超过八秒才清 Cookie 时仍等待成功，不能提前伪装退出", async () => {
    vi.useFakeTimers()
    useAuthStore.getState().logout()
    await vi.advanceTimersByTimeAsync(9000)
    expect(useAuthStore.getState().loggingOut).toBe(true)
    expect(useAuthStore.getState().user?.id).toBe("user-a")
    resolveLogout({ logout_url: "" })
    await vi.advanceTimersByTimeAsync(0)
    expect(useAuthStore.getState().user).toBeNull()
    expect(window.location.search).toBe("?logged_out=1")
  })

  it("登出请求失败时保留身份并允许重试", async () => {
    logoutApi.mockRejectedValue(new TypeError("network down"))
    useAuthStore.getState().logout()
    await vi.waitFor(() => expect(useAuthStore.getState().loggingOut).toBe(false))
    expect(useAuthStore.getState().user?.id).toBe("user-a")
    expect(useAuthStore.getState().error).toContain("退出登录失败")
    expect(connectMachine).toHaveBeenCalledOnce()
    expect(window.location.search).toBe("")
  })

  it("替换后端已有 redirect，回到明确退出的页面", async () => {
    const location = { origin: window.location.origin, href: "" }
    vi.stubGlobal("window", { location, history: window.history, setTimeout: window.setTimeout.bind(window) })
    useAuthStore.getState().logout()
    await vi.waitFor(() => expect(logoutApi).toHaveBeenCalledOnce())
    resolveLogout({ logout_url: "https://oauth.example/logout?redirect=https%3A%2F%2Fblade.example%2Fapi%2Fauth%2Flogin" })
    await vi.waitFor(() => expect(location.href).not.toBe(""))
    const redirect = new URL(location.href).searchParams.getAll("redirect")
    expect(redirect).toEqual([`${location.origin}/login?logged_out=1`])
  })

  it("其他标签页迟到写回 Cookie，刷新明确退出页也不恢复身份", async () => {
    window.history.replaceState(null, "", "/login?logged_out=1")
    getMeApi.mockResolvedValue({ token: "late-cookie-token", id: "user-a", username: "a", avatar_url: null })
    await useAuthStore.getState().hydrateFromCookie()
    expect(getMeApi).not.toHaveBeenCalled()
    expect(useAuthStore.getState().user).toBeNull()
    expect(useAuthStore.getState().token).toBeNull()
    expect(useAuthStore.getState().socketAuthToken).toBeNull()
    expect(localStorage.getItem("agent-auth")).toBeNull()
  })

  it("账号变化时递增身份世代", async () => {
    const previousEpoch = useAuthStore.getState().authEpoch
    getMeApi.mockResolvedValue({
      token: "user-b-token", id: "user-b", username: "user-b", avatar_url: null,
    })

    await useAuthStore.getState().checkAuth()

    expect(useAuthStore.getState().user?.id).toBe("user-b")
    expect(useAuthStore.getState().authEpoch).toBe(previousEpoch + 1)
  })

  it("旧 token 失效后仍能用当前 cookie 恢复身份", async () => {
    const { BladeApiError } = await import("@blade-hq/agent-client")
    getMeApi.mockRejectedValueOnce(new BladeApiError(new Response(null, { status: 401 }), "expired"))
    getMeApi.mockResolvedValueOnce({
      token: "cookie-token", id: "user-b", username: "user-b", avatar_url: null,
    })

    await useAuthStore.getState().hydrateFromCookie()

    expect(useAuthStore.getState().user?.id).toBe("user-b")
    expect(useAuthStore.getState().socketAuthToken).toBe("cookie-token")
    expect(useAuthStore.getState().loading).toBe(false)
  })
})

describe("登录状态确认", () => {
  it("临时网络失败不清空已有身份", async () => {
    disconnectMachine.mockReset()
    getMeApi.mockReset()
    useAuthStore.setState({ token: "token-a", user: { id: "user-a", username: "a", avatar_url: null } })
    getMeApi.mockRejectedValue(new TypeError("network down"))
    await useAuthStore.getState().checkAuth()
    expect(useAuthStore.getState().token).toBe("token-a")
    expect(useAuthStore.getState().user?.id).toBe("user-a")
    expect(disconnectMachine).not.toHaveBeenCalled()
  })

  it("401 才清空身份并断开本机", async () => {
    disconnectMachine.mockReset()
    getMeApi.mockReset()
    const { BladeApiError } = await import("@blade-hq/agent-client")
    getMeApi.mockRejectedValue(new BladeApiError(new Response(null, { status: 401 }), "expired"))
    useAuthStore.setState({ token: "token-a", user: { id: "user-a", username: "a", avatar_url: null } })
    await useAuthStore.getState().checkAuth()
    expect(useAuthStore.getState().token).toBeNull()
    expect(disconnectMachine).toHaveBeenCalledOnce()
  })

  it.each(["checkAuth", "hydrateFromCookie"] as const)("%s binds the desktop request to the current auth epoch", async (action) => {
    connectMachine.mockReset().mockResolvedValue(undefined)
    getMeApi.mockResolvedValue({ id: "user-a", username: "a", avatar_url: null, token: "fresh-token" })
    useAuthStore.setState({ token: action === "checkAuth" ? "token-a" : null, socketAuthToken: null, user: null, loggingOut: false, authEpoch: 100 })
    await useAuthStore.getState()[action]()
    const isCurrentIdentity = connectMachine.mock.calls[0][1] as () => boolean
    expect(isCurrentIdentity()).toBe(true)
    useAuthStore.setState({ authEpoch: useAuthStore.getState().authEpoch + 1 })
    expect(isCurrentIdentity()).toBe(false)
  })

})

describe("连接凭证保留服务端用途", () => {
  it.each([
    ["普通登录 cookie", "web-session-opaque", true],
    ["安卓登录", "ba-purpose-v1.owner.android", true],
    ["桌面登录", "ba-purpose-v1.owner.desktop", true],
    ["扩展登录", "ba-purpose-v1.owner.extension", false],
    ["SDK", "ba-purpose-v1.backend.sdk", false],
    ["历史 PAT", "sk-blade-v3-pat", false],
  ])("%s 的 /me 凭证原样交给 Socket.IO", async (_label, wire, cookie) => {
    window.history.replaceState(null, "", "/")
    useAuthStore.setState({ token: cookie ? null : wire, socketAuthToken: null, user: null, loggingOut: false })
    getMeApi.mockResolvedValue({ token: wire, id: "native-user", username: "native-user", avatar_url: null })
    if (cookie) await useAuthStore.getState().hydrateFromCookie()
    else await useAuthStore.getState().checkAuth()
    const auth = useAuthStore.getState()
    // Same selection used by bootstrap's AgentSocket socketToken callback.
    expect(auth.token ?? auth.socketAuthToken).toBe(wire)
    if (cookie) expect(auth.token).toBeNull()
  })
})
