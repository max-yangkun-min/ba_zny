import { describe, expect, it, vi } from "vitest"
import {
  EMPTY_PLATFORM_ENDPOINTS,
  loadPlatformEndpoints,
  parsePlatformEndpoints,
  resolveServiceUrl,
} from "../src/platform-endpoints"

describe("平台端点配置", () => {
  it("深层 SPA 路由默认从当前 origin 根目录读取配置", async () => {
    vi.stubGlobal("document", {
      baseURI: "https://agent.example.com/chat/session-1",
      querySelector: () => null,
    })
    vi.stubGlobal("location", { origin: "https://agent.example.com" })
    const fetchImpl = vi.fn(async () => Response.json({ services: {} }))

    try {
      await loadPlatformEndpoints({ fetchImpl })
      expect(fetchImpl).toHaveBeenCalledWith(
        new URL("https://agent.example.com/config.json"),
        expect.any(Object),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("从当前部署路径自定位 config.json", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        services: {
          hub: "https://example.com/hub/",
          os: "http://192.168.130.22",
          tile: "https://maps.example.com",
        },
      }),
    )

    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/blade/",
        fetchImpl,
      }),
    ).resolves.toEqual({
      services: {
        hub: "https://example.com/hub",
        os: "http://192.168.130.22",
        tile: "https://maps.example.com",
      },
    })
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL("https://agent.example.com/blade/config.json"),
      expect.objectContaining({
        cache: "no-store",
        credentials: "same-origin",
        signal: expect.any(AbortSignal),
      }),
    )
  })

  it("配置缺失、请求失败或 payload 非法时返回空配置", async () => {
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () => new Response(null, { status: 404 })),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () => Response.json({ services: { hub: "file:///tmp" } })),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () =>
          Response.json({ services: { agent: "https://example.com/blade" } }),
        ),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () =>
          Response.json({ services: { agent: "https://example.com\\blade" } }),
        ),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () =>
          Response.json({ services: { agent: "https://agent.example.com", tile: "https://bad host" } }),
        ),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    await expect(
      loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        fetchImpl: vi.fn(async () => {
          throw new Error("offline")
        }),
      }),
    ).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
  })

  it("忽略不消费的共享字段并按服务基路径拼接", () => {
    const endpoints = parsePlatformEndpoints({
      services: {
        hub: "https://example.com/hub",
        futureService: "https://future.example.com",
      },
      futureField: { enabled: true },
    })
    expect(endpoints).not.toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "/skills/42")).toBe(
      "https://example.com/hub/skills/42",
    )
    expect(resolveServiceUrl(endpoints!, "hub", "https://evil.example/x")).toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "//evil.example/x")).toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "\\\\evil.example/x")).toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "../admin")).toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "%2e%2e/admin")).toBeNull()
    expect(resolveServiceUrl(endpoints!, "hub", "/skills/42?q=1#result")).toBe(
      "https://example.com/hub/skills/42?q=1#result",
    )
    expect(resolveServiceUrl(endpoints!, "os")).toBeNull()
  })

  it("配置请求超时不阻断页面启动", async () => {
    vi.useFakeTimers()
    try {
      const request = loadPlatformEndpoints({
        baseUrl: "https://agent.example.com/",
        timeoutMs: 10,
        fetchImpl: vi.fn(
          async (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
            }),
        ),
      })
      await vi.advanceTimersByTimeAsync(10)
      await expect(request).resolves.toBe(EMPTY_PLATFORM_ENDPOINTS)
    } finally {
      vi.useRealTimers()
    }
  })
})
