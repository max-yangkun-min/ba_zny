import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 测试 SDK 0.4.4+ 的 401 → /api/auth/refresh 自动续期路径。
//
// client.ts 通过 import 全局 fetch + useAuthStore；这里用 vi.stubGlobal 替换 fetch，
// 用 vi.doMock 替换 auth-store 来观察 token clear。

type FetchCall = {
  url: string
  init?: RequestInit
}

async function loadClient(options: {
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response>
  setAuthState?: ReturnType<typeof vi.fn>
}) {
  vi.resetModules()
  const calls: FetchCall[] = []
  const setAuthState = options.setAuthState ?? vi.fn()

  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return options.fetchHandler(url, init)
  })

  vi.doMock("../stores/auth-store", () => ({
    useAuthStore: {
      getState: () => ({ token: null }),
      setState: setAuthState,
    },
  }))

  const module = await import("./client")
  return { apiFetch: module.apiFetch, calls, setAuthState }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("apiFetch refresh-on-401", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("retries original request after a successful /api/auth/refresh", async () => {
    let widgetSeen = 0
    const fetchHandler = async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        return jsonResponse({ ok: true })
      }
      widgetSeen += 1
      if (widgetSeen === 1) {
        return jsonResponse({ detail: "Unauthorized" }, 401)
      }
      return jsonResponse({ items: [] })
    }
    const { apiFetch, calls, setAuthState } = await loadClient({ fetchHandler })

    const result = await apiFetch<{ items: number[] }>("/api/widgets")
    expect(result).toEqual({ items: [] })
    expect(calls.map((c) => c.url)).toEqual([
      "/api/widgets",
      "/api/auth/refresh",
      "/api/widgets",
    ])
    // refresh 成功后清掉 persisted Bearer token，让重试 + 后续都走 cookie 验签
    expect(setAuthState).toHaveBeenCalledWith({ token: null })
  })

  it("does not loop when /api/auth/refresh itself returns 401", async () => {
    let refreshCalls = 0
    const fetchHandler = async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        refreshCalls += 1
        return jsonResponse({ detail: "Refresh failed" }, 401)
      }
      return jsonResponse({ detail: "Unauthorized" }, 401)
    }
    const { apiFetch, calls } = await loadClient({ fetchHandler })

    await expect(apiFetch("/api/widgets")).rejects.toThrow(/Unauthorized/)
    expect(refreshCalls).toBe(1)
    expect(calls.filter((c) => c.url.endsWith("/api/widgets")).length).toBe(1)
  })

  it("propagates original 401 when refresh fails (network error)", async () => {
    const fetchHandler = async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        throw new Error("network down")
      }
      return jsonResponse({ detail: "Unauthorized" }, 401)
    }
    const { apiFetch } = await loadClient({ fetchHandler })

    await expect(apiFetch("/api/widgets")).rejects.toThrow(/Unauthorized/)
  })

  it("shares a single in-flight refresh across concurrent 401s", async () => {
    let refreshCalls = 0
    const widgetSeen = new Map<string, number>()
    const fetchHandler = async (url: string) => {
      if (url.endsWith("/api/auth/refresh")) {
        refreshCalls += 1
        await new Promise((r) => setTimeout(r, 10))
        return jsonResponse({ ok: true })
      }
      const seen = (widgetSeen.get(url) ?? 0) + 1
      widgetSeen.set(url, seen)
      if (seen === 1) {
        return jsonResponse({ detail: "Unauthorized" }, 401)
      }
      return jsonResponse({ items: [url] })
    }
    const { apiFetch } = await loadClient({ fetchHandler })

    const [a, b] = await Promise.all([
      apiFetch<{ items: string[] }>("/api/a"),
      apiFetch<{ items: string[] }>("/api/b"),
    ])
    expect(a.items).toEqual(["/api/a"])
    expect(b.items).toEqual(["/api/b"])
    expect(refreshCalls).toBe(1)
  })
})
