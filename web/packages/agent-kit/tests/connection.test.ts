import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BladeClient,
  type BladeAuthStorage,
  type BladeStoredAuth,
  resolveBladeBaseUrl,
} from "../src/client"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("BladeClient automatic connection", () => {
  it("derives hostname and port 8020 from the browser page", () => {
    vi.stubGlobal("window", {
      location: {
        hostname: "demo.example.com",
        origin: "https://demo.example.com:5173",
        protocol: "https:",
      },
    })

    expect(resolveBladeBaseUrl()).toBe("https://demo.example.com:8020")
    expect(resolveBladeBaseUrl({ port: 9000 })).toBe("https://demo.example.com:9000")
    expect(new BladeClient().baseUrl).toBe("https://demo.example.com:8020")
  })

  it("requires an explicit baseUrl outside the browser", () => {
    expect(() => new BladeClient()).toThrow(/requires baseUrl outside a browser/)
  })

  it("rejects ambiguous and unsafe URL configuration", () => {
    expect(() =>
      resolveBladeBaseUrl({ baseUrl: "https://blade.example.com", port: 8020 }),
    ).toThrow(/cannot be configured at the same time/)
    expect(() => resolveBladeBaseUrl({ baseUrl: "https://user:pass@example.com" })).toThrow(
      /without embedded credentials/,
    )
    expect(() => resolveBladeBaseUrl({ baseUrl: "ftp://example.com" })).toThrow(/HTTP\(S\)/)
    expect(() => resolveBladeBaseUrl({ baseUrl: "https://example.com/blade?source=x" })).toThrow(
      /query, or fragment/,
    )
    expect(() => resolveBladeBaseUrl({ baseUrl: "https://example.com/blade#section" })).toThrow(
      /query, or fragment/,
    )
  })

  it("restores a saved PAT for the current backend", async () => {
    const stored: BladeStoredAuth = {
      accessToken: "sk-blade-v3-saved",
      user: { id: "user-1", username: "alice", avatar_url: null },
      savedAt: new Date().toISOString(),
    }
    const storage: BladeAuthStorage = {
      get: vi.fn(() => stored),
      set: vi.fn(),
      remove: vi.fn(),
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/health")) return healthResponse()
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-blade-v3-saved")
      return jsonResponse({
        id: "user-1",
        username: "alice",
        display_name: "Alice",
        avatar_url: null,
        token: "sk-blade-v3-saved",
        auth_type: "api_key",
      })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      authStorage: storage,
      fetchImpl: fetchImpl as typeof fetch,
    })
    const reconnectSocket = vi.spyOn(client, "_reconnectSocketWithCurrentAuth")

    const snapshot = await client.auth.restore()
    expect(client.options.authStorage).toBe(storage)
    expect(storage.get).toHaveBeenCalledOnce()
    expect(snapshot.status).toBe("connected")
    expect(snapshot.user?.id).toBe("user-1")
    expect(reconnectSocket).toHaveBeenCalledOnce()
    expect(storage.get).toHaveBeenCalledWith(
      "blade-agent:auth:v1:https%3A%2F%2Fblade.example.com",
    )
  })

  it("completes popup authorization without exposing the PAT in the message", async () => {
    const popup = {
      closed: false,
      close: vi.fn(),
      location: { href: "about:blank" },
    } as unknown as Window
    const browser = createFakeBrowserWindow(popup)
    vi.stubGlobal("window", browser.window)
    vi.stubGlobal("crypto", {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(7)
        return bytes
      },
    })
    const storage: BladeAuthStorage = {
      get: vi.fn(() => null),
      set: vi.fn(),
      remove: vi.fn(),
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/health")) return healthResponse()
      if (url.endsWith("/api/auth/sdk/token")) {
        expect(init?.credentials).toBe("omit")
        const body = JSON.parse(String(init?.body)) as Record<string, string>
        expect(body.code).toBe("one-time-code")
        expect(body.client_origin).toBe("http://app.example.com")
        return jsonResponse({
          access_token: "sk-blade-v3-issued",
          token_type: "Bearer",
          user: { id: "user-1", username: "alice", avatar_url: null },
        })
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer sk-blade-v3-issued")
      expect(init?.credentials).toBe("omit")
      return jsonResponse({
        id: "user-1",
        username: "alice",
        display_name: "Alice",
        avatar_url: null,
        token: "sk-blade-v3-issued",
        auth_type: "api_key",
      })
    })
    const client = new BladeClient({
      baseUrl: "http://blade.example.com",
      authStorage: storage,
      fetchImpl: fetchImpl as typeof fetch,
    })

    const pending = client.auth.connectWithPopup()
    expect(browser.open).toHaveBeenCalledOnce()
    expect(browser.open.mock.calls[0]?.[0]).toBe("")
    await vi.waitFor(() => expect(popup.location.href).toContain("/api/auth/sdk/authorize"))
    const authorizeUrl = new URL(popup.location.href)
    const state = authorizeUrl.searchParams.get("state")
    expect(state).toBe("07".repeat(24))

    browser.emitMessage({
      source: popup,
      origin: "http://blade.example.com",
      data: {
        type: "blade-agent:sdk-auth",
        version: 1,
        status: "success",
        state,
        code: "one-time-code",
      },
    })

    await expect(pending).resolves.toMatchObject({ id: "user-1" })
    expect(storage.set).toHaveBeenCalledWith(
      "blade-agent:auth:v1:http%3A%2F%2Fblade.example.com",
      expect.objectContaining({ accessToken: "sk-blade-v3-issued" }),
    )
    expect(browser.lastMessage?.data).not.toHaveProperty("access_token")
  })

  it("reports popup blocking with an actionable error", async () => {
    const browser = createFakeBrowserWindow(null)
    vi.stubGlobal("window", browser.window)
    const client = new BladeClient({
      baseUrl: "http://blade.example.com",
      authStorage: false,
      fetchImpl: vi.fn(async () => healthResponse()) as typeof fetch,
    })

    await expect(client.auth.connectWithPopup()).rejects.toMatchObject({
      code: "popup_blocked",
    })
    expect(client.auth.getConnectionSnapshot().error?.code).toBe("popup_blocked")
  })

  it("never stores a previous backend PAT under a new backend key", async () => {
    const popup = {
      closed: false,
      close: vi.fn(),
      location: { href: "about:blank" },
    } as unknown as Window
    const browser = createFakeBrowserWindow(popup)
    vi.stubGlobal("window", browser.window)
    const write = deferred<void>()
    const storage: BladeAuthStorage = {
      get: vi.fn(() => null),
      set: vi.fn(() => write.promise),
      remove: vi.fn(),
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/api/health")) return healthResponse()
      if (url.endsWith("/api/auth/sdk/token")) {
        return jsonResponse({
          access_token: "sk-blade-v3-backend-a",
          token_type: "Bearer",
          user: { id: "user-1", username: "alice", avatar_url: null },
        })
      }
      return jsonResponse({
        id: "user-1",
        username: "alice",
        display_name: "Alice",
        avatar_url: null,
        token: "sk-blade-v3-backend-a",
        auth_type: "api_key",
      })
    })
    const client = new BladeClient({
      baseUrl: "http://backend-a.example.com",
      authStorage: storage,
      fetchImpl: fetchImpl as typeof fetch,
    })

    const pending = client.auth.connectWithPopup()
    await vi.waitFor(() => expect(popup.location.href).toContain("/api/auth/sdk/authorize"))
    const state = new URL(popup.location.href).searchParams.get("state")
    browser.emitMessage({
      source: popup,
      origin: "http://backend-a.example.com",
      data: {
        type: "blade-agent:sdk-auth",
        version: 1,
        status: "success",
        state,
        code: "one-time-code",
      },
    })
    await vi.waitFor(() => expect(storage.set).toHaveBeenCalledOnce())
    const rejected = expect(pending).rejects.toMatchObject({ code: "invalid_url" })

    client.setBaseUrl("http://backend-b.example.com")
    write.reject(new Error("storage failed"))

    await rejected
    expect(storage.set).toHaveBeenCalledWith(
      "blade-agent:auth:v1:http%3A%2F%2Fbackend-a.example.com",
      expect.objectContaining({ accessToken: "sk-blade-v3-backend-a" }),
    )
    expect(storage.set).not.toHaveBeenCalledWith(
      "blade-agent:auth:v1:http%3A%2F%2Fbackend-b.example.com",
      expect.anything(),
    )
  })

  it("ignores a delayed 401 from the previous backend", async () => {
    const oldResponse = deferred<Response>()
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith("/api/health")) return Promise.resolve(healthResponse())
      return oldResponse.promise
    })
    const client = new BladeClient({
      baseUrl: "http://backend-a.example.com",
      authStorage: false,
      fetchImpl: fetchImpl as typeof fetch,
    })
    client._setManagedToken("sk-blade-v3-backend-a")
    const handleUnauthorized = vi.spyOn(client.auth, "_handleUnauthorized")
    const pending = client.json("GET", "/api/data")
    const rejected = expect(pending).rejects.toMatchObject({ status: 401 })

    client.setBaseUrl("http://backend-b.example.com")
    await client.auth.restore()
    client._setManagedToken("sk-blade-v3-backend-b")
    oldResponse.resolve(jsonResponse({ detail: "Unauthorized" }, { status: 401 }))

    await rejected
    expect(handleUnauthorized).not.toHaveBeenCalled()
  })

  it("reports an invalid explicit token as an authentication error", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/health")) return healthResponse()
      return jsonResponse({ detail: "Unauthorized" }, { status: 401 })
    })
    const client = new BladeClient({
      baseUrl: "http://blade.example.com",
      token: "expired-explicit-token",
      fetchImpl: fetchImpl as typeof fetch,
    })

    const snapshot = await client.auth.restore()

    expect(snapshot.status).toBe("expired")
    expect(snapshot.error?.code).toBe("invalid_credentials")
    expect(client.options.token).toBe("expired-explicit-token")
  })

  it("never appends an SDK-managed PAT to an authenticated URL", () => {
    const client = new BladeClient({
      baseUrl: "http://blade.example.com",
      authStorage: false,
    })
    client._setManagedToken("sk-blade-v3-managed")

    expect(client.buildAuthedUrl("/api/sessions/session-1/export")).toBe(
      "http://blade.example.com/api/sessions/session-1/export",
    )
  })

  it("expires managed auth when an XHR upload returns 401", async () => {
    const xhr = installFakeXhr(401, JSON.stringify({ detail: "Unauthorized" }))
    const storage: BladeAuthStorage = {
      get: vi.fn(),
      set: vi.fn(),
      remove: vi.fn(),
    }
    const client = new BladeClient({
      baseUrl: "http://blade.example.com",
      authStorage: storage,
    })
    client._setManagedToken("sk-blade-v3-managed")

    await expect(
      client.formData("POST", "/api/upload", new FormData(), {
        onUploadProgress: vi.fn(),
      }),
    ).rejects.toMatchObject({ status: 401 })
    await vi.waitFor(() => expect(client.auth.getConnectionSnapshot().status).toBe("expired"))
    expect(storage.remove).toHaveBeenCalledOnce()
    expect(xhr.withCredentials).toBe(true)
  })

  it("does not clear the new backend storage after an old restore returns 401", async () => {
    const oldResponse = deferred<Response>()
    const backendA: BladeStoredAuth = {
      accessToken: "sk-blade-v3-backend-a",
      user: { id: "user-a", username: "alice", avatar_url: null },
      savedAt: new Date().toISOString(),
    }
    const backendB: BladeStoredAuth = {
      accessToken: "sk-blade-v3-backend-b",
      user: { id: "user-b", username: "bob", avatar_url: null },
      savedAt: new Date().toISOString(),
    }
    const storage: BladeAuthStorage = {
      get: vi.fn((key: string) => (key.includes("backend-a") ? backendA : backendB)),
      set: vi.fn(),
      remove: vi.fn(),
    }
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/health")) return Promise.resolve(healthResponse())
      const token = new Headers(init?.headers).get("Authorization")
      if (token === "Bearer sk-blade-v3-backend-a") return oldResponse.promise
      return Promise.resolve(
        jsonResponse({
          id: "user-b",
          username: "bob",
          display_name: "Bob",
          avatar_url: null,
          token: "sk-blade-v3-backend-b",
          auth_type: "api_key",
        }),
      )
    })
    const client = new BladeClient({
      baseUrl: "http://backend-a.example.com",
      authStorage: storage,
      fetchImpl: fetchImpl as typeof fetch,
    })

    const firstRestore = client.auth.restore()
    await vi.waitFor(() =>
      expect(fetchImpl).toHaveBeenCalledWith(
        "http://backend-a.example.com/api/auth/me",
        expect.anything(),
      ),
    )
    client.setBaseUrl("http://backend-b.example.com")
    oldResponse.resolve(jsonResponse({ detail: "Unauthorized" }, { status: 401 }))

    await firstRestore
    await vi.waitFor(() => expect(client.auth.getConnectionSnapshot().user?.id).toBe("user-b"))
    expect(storage.remove).not.toHaveBeenCalledWith(
      "blade-agent:auth:v1:http%3A%2F%2Fbackend-b.example.com",
    )
  })

  it("does not expire the new backend after old async cleanup finishes", async () => {
    const removal = deferred<void>()
    const backendB: BladeStoredAuth = {
      accessToken: "sk-blade-v3-backend-b",
      user: { id: "user-b", username: "bob", avatar_url: null },
      savedAt: new Date().toISOString(),
    }
    const storage: BladeAuthStorage = {
      get: vi.fn(() => backendB),
      set: vi.fn(),
      remove: vi.fn(() => removal.promise),
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/health")) return healthResponse()
      return jsonResponse({
        id: "user-b",
        username: "bob",
        display_name: "Bob",
        avatar_url: null,
        token: "sk-blade-v3-backend-b",
        auth_type: "api_key",
      })
    })
    const client = new BladeClient({
      baseUrl: "http://backend-a.example.com",
      authStorage: storage,
      fetchImpl: fetchImpl as typeof fetch,
    })
    client._setManagedToken("sk-blade-v3-backend-a")

    const oldCleanup = client.auth._handleUnauthorized()
    await vi.waitFor(() => expect(storage.remove).toHaveBeenCalledOnce())
    client.setBaseUrl("http://backend-b.example.com")
    await vi.waitFor(() => expect(client.auth.getConnectionSnapshot().user?.id).toBe("user-b"))
    removal.resolve()
    await oldCleanup

    expect(client.auth.getConnectionSnapshot()).toMatchObject({
      status: "connected",
      user: { id: "user-b" },
    })
    expect(storage.remove).toHaveBeenCalledWith(
      "blade-agent:auth:v1:http%3A%2F%2Fbackend-a.example.com",
    )
  })
})

function createFakeBrowserWindow(popup: Window | null) {
  const listeners = new Set<(event: MessageEvent) => void>()
  const nativeSetInterval = globalThis.setInterval
  const nativeClearInterval = globalThis.clearInterval
  const nativeSetTimeout = globalThis.setTimeout
  const nativeClearTimeout = globalThis.clearTimeout
  const open = vi.fn((_url?: string) => popup)
  let lastMessage: MessageEvent | null = null
  const fakeWindow = {
    location: {
      hostname: "app.example.com",
      origin: "http://app.example.com",
      protocol: "http:",
    },
    open,
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") listeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") listeners.delete(listener)
    },
    setInterval: (handler: TimerHandler, timeout?: number) =>
      nativeSetInterval(handler, timeout) as unknown as number,
    clearInterval: (id: number) => nativeClearInterval(id),
    setTimeout: (handler: TimerHandler, timeout?: number) =>
      nativeSetTimeout(handler, timeout) as unknown as number,
    clearTimeout: (id: number) => nativeClearTimeout(id),
  } as unknown as Window
  return {
    window: fakeWindow,
    open,
    get lastMessage() {
      return lastMessage
    },
    emitMessage(event: Partial<MessageEvent>) {
      lastMessage = event as MessageEvent
      for (const listener of listeners) listener(lastMessage)
    },
  }
}

function healthResponse(): Response {
  return jsonResponse({ status: "ok", service: "blade-agent", sdk_auth_version: "1" })
}

function jsonResponse(value: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function installFakeXhr(status: number, responseText: string) {
  const instance = {
    status,
    statusText: status === 401 ? "Unauthorized" : "OK",
    responseText,
    withCredentials: false,
    upload: {} as XMLHttpRequestUpload,
    onerror: null as (() => void) | null,
    ontimeout: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onload: null as (() => void) | null,
    open: vi.fn(),
    setRequestHeader: vi.fn(),
    getAllResponseHeaders: vi.fn(() => "content-type: application/json"),
    send: vi.fn(() => queueMicrotask(() => instance.onload?.())),
  }
  vi.stubGlobal("XMLHttpRequest", vi.fn(() => instance))
  return instance
}
