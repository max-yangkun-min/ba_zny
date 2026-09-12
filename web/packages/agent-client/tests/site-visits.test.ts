import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

const SUMMARY = {
  date: "2026-09-10",
  timezone: "Asia/Shanghai",
  today_uv: 12,
  today_pv: 45,
  total_pv: 678,
  as_of: "2026-09-10T08:30:00Z",
}

describe("站点访问统计通道", () => {
  it("挂起请求超时取消且不重试，覆盖响应体读取", async () => {
    vi.useFakeTimers()
    try {
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal
        return new Response(new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")))
          },
        }))
      })
      const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
      const result = expect(client.siteVisits.summary()).rejects.toMatchObject({ name: "AbortError" })
      await vi.advanceTimersByTimeAsync(5_000)
      await result
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("上报与读取都走匿名传输：不带 bearer、不触发登录刷新", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      if (String(input).endsWith("/api/auth/refresh")) {
        throw new Error("统计通道不得调用登录刷新")
      }
      return Response.json(SUMMARY, { status: String(input).endsWith("/api/site-visits") && init?.method === "POST" ? 202 : 200 })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: () => "personal-access-token",
      fetchImpl,
    })

    await expect(client.siteVisits.record()).resolves.toEqual(SUMMARY)
    await expect(client.siteVisits.summary()).resolves.toEqual(SUMMARY)

    expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
      ["POST", "https://blade.example.com/api/site-visits"],
      ["GET", "https://blade.example.com/api/site-visits"],
    ])
    for (const call of calls) {
      const headers = new Headers(call.init?.headers)
      // 登录用户的 PAT 不能进统计请求：这条链路必须与鉴权完全分离。
      expect(headers.has("authorization")).toBe(false)
      // 匿名的访客 Cookie 是唯一的去重依据，必须随请求往返。
      expect(call.init?.credentials).toBe("include")
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("统计请求返回 401 时不刷新登录、不重试", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/auth/refresh")) {
        throw new Error("统计通道不得调用登录刷新")
      }
      return new Response(null, { status: 401 })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: () => null,
      fetchImpl,
    })

    await expect(client.siteVisits.summary()).rejects.toMatchObject({ status: 401 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("baseUrl 带路径前缀时统计请求落在同一个后端入口", async () => {
    const fetchImpl = vi.fn(async () => Response.json(SUMMARY))
    const client = new BladeClient({ baseUrl: "https://host.example.com/blade", fetchImpl })

    await client.siteVisits.summary()

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://host.example.com/blade/api/site-visits",
      expect.objectContaining({ method: "GET" }),
    )
  })
})
