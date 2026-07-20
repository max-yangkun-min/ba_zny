import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { bootstrapBladeClient } from "../../src/react/bootstrap"
import { bridgeSocketEvents } from "../../src/react/sockets/event-bridge"
import { useAuthStore } from "../../src/react/stores/auth-store"

type SocketOptions = {
  auth?: (callback: (payload: unknown) => void) => void
  query?: Record<string, string>
}

const socketIoMock = vi.hoisted(() => ({
  io: vi.fn((_baseUrl: string, _options: SocketOptions) => ({
    removeAllListeners: vi.fn(),
    disconnect: vi.fn(),
  })),
}))

vi.mock("socket.io-client", () => ({
  io: socketIoMock.io,
}))

vi.mock("../../src/react/sockets/event-bridge", () => ({
  bridgeSocketEvents: vi.fn(),
}))

vi.mock("../../src/react/lib/parent-bridge", () => ({
  attachHostBridgeListener: vi.fn(() => vi.fn()),
}))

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

describe("bootstrapBladeClient", () => {
  let originalLocalStorage: typeof globalThis.localStorage | undefined

  beforeEach(() => {
    originalLocalStorage = globalThis.localStorage
    globalThis.localStorage = new MemoryStorage() as unknown as Storage
  })

  afterEach(() => {
    vi.restoreAllMocks()
    socketIoMock.io.mockClear()
    vi.mocked(bridgeSocketEvents).mockClear()
    useAuthStore.setState({
      token: null,
      socketAuthToken: null,
      user: null,
      loading: false,
      error: null,
    })

    if (originalLocalStorage === undefined) {
      Reflect.deleteProperty(globalThis, "localStorage")
      return
    }

    globalThis.localStorage = originalLocalStorage
  })

  it("keeps cookie-hydrated socket tokens out of REST auth", async () => {
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(jsonResponse({ ok: true }))
    const client = bootstrapBladeClient({ baseUrl: "http://x" })
    useAuthStore.setState({
      token: null,
      socketAuthToken: "jwt-x",
      user: {
        id: "cookie-user-id",
        username: "cookie-user",
        avatar_url: null,
      },
      loading: false,
      error: null,
    })

    await client.json("GET", "/api/y")
    client.socket()

    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).has("Authorization")).toBe(false)
    const socketOptions = socketIoMock.io.mock.calls[0]?.[1] as SocketOptions | undefined
    const socketAuth = socketOptions?.auth
    expect(socketAuth).toEqual(expect.any(Function))
    expect(socketOptions?.query).toBeUndefined()
    if (!socketAuth) {
      throw new Error("Socket auth callback was not configured")
    }

    let authPayload: unknown
    socketAuth((payload: unknown) => {
      authPayload = payload
    })
    expect(authPayload).toEqual({ token: "jwt-x" })
  })

  it("rebinds the React socket bridge after changing the backend", () => {
    const client = bootstrapBladeClient({ baseUrl: "http://old.example.com" })
    useAuthStore.setState({
      token: "old-rest-token",
      socketAuthToken: "old-socket-token",
      user: { id: "old-user", username: "old-user", avatar_url: null },
    })

    expect(bridgeSocketEvents).toHaveBeenCalledTimes(1)
    client.setBaseUrl("http://new.example.com")

    expect(bridgeSocketEvents).toHaveBeenCalledTimes(2)
    expect(bridgeSocketEvents).toHaveBeenLastCalledWith(client, expect.any(Object))
    expect(useAuthStore.getState()).toMatchObject({
      token: null,
      socketAuthToken: null,
      user: null,
    })
  })
})

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("content-type", "application/json")
  return new Response(JSON.stringify(body), {
    ...init,
    headers,
  })
}
