import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

class MemoryStorage {
  private readonly store = new Map<string, string>()
  get length() {
    return this.store.size
  }

  getItem(key: string) {
    return this.store.get(key) ?? null
  }

  key(index: number) {
    return Array.from(this.store.keys())[index] ?? null
  }

  setItem(key: string, value: string) {
    this.store.set(key, value)
  }

  removeItem(key: string) {
    this.store.delete(key)
  }

  clear() {
    this.store.clear()
  }
}

type AuthApiMock = {
  getMe: ReturnType<typeof vi.fn>
  logout: ReturnType<typeof vi.fn>
}

async function loadAuthStore(options: {
  authApi?: Partial<AuthApiMock>
  reconnect?: ReturnType<typeof vi.fn>
  fetchSessions?: ReturnType<typeof vi.fn>
  resetSessions?: ReturnType<typeof vi.fn>
}) {
  vi.resetModules()

  const reconnect = options.reconnect ?? vi.fn()
  const fetchSessions = options.fetchSessions ?? vi.fn().mockResolvedValue(undefined)
  const resetSessions = options.resetSessions ?? vi.fn()
  const authApi: AuthApiMock = {
    getMe: options.authApi?.getMe ?? vi.fn(),
    logout: options.authApi?.logout ?? vi.fn(),
  }

  vi.doMock("../../../src/react/stores/../api/auth", () => authApi)
  vi.doMock("../../../src/react/stores/../sockets/socket-state", () => ({
    agentSocket: { reconnect },
  }))
  vi.doMock("../../../src/react/stores/./session-store", () => ({
    useSessionStore: {
      getState: () => ({
        fetchSessions,
        reset: resetSessions,
      }),
    },
  }))

  const module = await import("../../../src/react/stores/./auth-store")
  return { useAuthStore: module.useAuthStore, authApi, reconnect, fetchSessions, resetSessions }
}

describe("auth store", () => {
  let originalLocalStorage: typeof globalThis.localStorage | undefined

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage
    globalThis.localStorage = new MemoryStorage() as unknown as Storage
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()

    if (originalLocalStorage === undefined) {
      Reflect.deleteProperty(globalThis, "localStorage")
      return
    }

    globalThis.localStorage = originalLocalStorage
  })

  it("keeps cookie hydration out of persisted storage", async () => {
    const { useAuthStore, authApi, reconnect, fetchSessions } = await loadAuthStore({})
    authApi.getMe.mockResolvedValue({
      id: "cookie-user-id",
      username: "cookie-user",
      avatar_url: "https://example.com/cookie.png",
      token: "cookie-token",
      auth_type: "casdoor",
    })

    await useAuthStore.getState().hydrateFromCookie()

    expect(useAuthStore.getState().token).toBeNull()
    expect(useAuthStore.getState().user).toEqual({
      id: "cookie-user-id",
      username: "cookie-user",
      avatar_url: "https://example.com/cookie.png",
    })
    expect(globalThis.localStorage.getItem("agent-auth")).toBeNull()
    expect(reconnect).toHaveBeenCalledTimes(1)
    expect(fetchSessions).toHaveBeenCalledTimes(1)
  })

  it("keeps persisted bearer state valid via checkAuth", async () => {
    const { useAuthStore, authApi } = await loadAuthStore({})
    authApi.getMe.mockResolvedValue({
      id: "bearer-user-id",
      username: "bearer-user",
      avatar_url: null,
      token: "bearer-token",
      auth_type: "casdoor",
    })

    useAuthStore.setState({
      token: "bearer-token",
      socketAuthToken: null,
      user: {
        id: "bearer-user-id",
        username: "bearer-user",
        avatar_url: null,
      },
      loading: false,
      error: null,
    })
    await useAuthStore.getState().checkAuth()

    expect(useAuthStore.getState().token).toBe("bearer-token")
    expect(globalThis.localStorage.getItem("agent-auth")).toContain("bearer-token")
  })
})
