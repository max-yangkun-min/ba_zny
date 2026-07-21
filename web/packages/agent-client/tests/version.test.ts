import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import {
  MIN_SERVER_VERSION,
  SDK_VERSION,
  VersionMismatchError,
  assertVersionCompatible,
  compareVersions,
  isPrerelease,
} from "../src/version"

describe("版本号解析", () => {
  it("按主次修订逐位比较", () => {
    expect(compareVersions("1.1.1", "1.1.1")).toBe(0)
    expect(compareVersions("1.1.0", "1.1.1")).toBeLessThan(0)
    expect(compareVersions("1.2.0", "1.1.9")).toBeGreaterThan(0)
    expect(compareVersions("2.0.0", "1.99.99")).toBeGreaterThan(0)
  })

  it("忽略预发布与构建元数据后缀", () => {
    expect(compareVersions("1.1.1-dev.3", "1.1.1")).toBe(0)
    expect(compareVersions("1.1.1+local", "1.1.1")).toBe(0)
  })

  it("识别预发布版本", () => {
    expect(isPrerelease("1.1.1")).toBe(false)
    expect(isPrerelease("1.1.1-dev.3")).toBe(true)
    expect(isPrerelease("0.0.0+local")).toBe(true)
    expect(isPrerelease("未知版本")).toBe(true)
  })
})

describe("assertVersionCompatible", () => {
  it("版本 API 不存在（旧 Server）时拒绝连接，并指路 agent-kit 1.1.0", () => {
    let error: unknown
    try {
      assertVersionCompatible(null)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(VersionMismatchError)
    const mismatch = error as VersionMismatchError
    expect(mismatch.serverVersion).toBeNull()
    expect(mismatch.sdkVersion).toBe(SDK_VERSION)
    expect(mismatch.message).toContain("@blade-hq/agent-kit@1.1.0")
    expect(mismatch.message).toContain(MIN_SERVER_VERSION)
  })

  it("正式版 Server 版本低于下限时拒绝连接", () => {
    expect(() => assertVersionCompatible({ version: "1.1.0" })).toThrow(VersionMismatchError)
    expect(() => assertVersionCompatible({ version: "0.9.0" })).toThrow(VersionMismatchError)
  })

  it("报错文案同时包含双方版本号与建议动作", () => {
    try {
      assertVersionCompatible({ version: "1.1.0" })
      expect.unreachable("应当抛出 VersionMismatchError")
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain("1.1.0")
      expect(message).toContain(SDK_VERSION)
      expect(message).toContain("升级")
    }
  })

  it("达到下限的 Server 放行", () => {
    expect(() => assertVersionCompatible({ version: MIN_SERVER_VERSION })).not.toThrow()
    expect(() => assertVersionCompatible({ version: "1.2.0" })).not.toThrow()
  })

  it("预发布/开发版 Server 不拦截，避免卡住开发环境", () => {
    expect(() => assertVersionCompatible({ version: "1.1.0-dev.5" })).not.toThrow()
    expect(() => assertVersionCompatible({ version: "0.0.0+local" })).not.toThrow()
  })

  it("Server 抬高 min_sdk 时提示升级 SDK", () => {
    expect(() => assertVersionCompatible({ version: "1.2.0", min_sdk: "3.0.0" })).toThrow(
      /升级到 3\.0\.0/,
    )
    expect(() =>
      assertVersionCompatible({ version: "1.2.0", min_sdk: SDK_VERSION }),
    ).not.toThrow()
  })
})

function clientWithVersionResponse(response: Response | Error) {
  const fetchImpl = vi.fn(async () => {
    if (response instanceof Error) throw response
    return response.clone()
  })
  const client = new BladeClient({
    baseUrl: "https://blade.example.com",
    token: "pat-test",
    fetchImpl: fetchImpl as unknown as typeof fetch,
  })
  return { client, fetchImpl }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("BladeClient.ensureVersionCompatible", () => {
  it("Server 版本达标时通过", async () => {
    const { client } = clientWithVersionResponse(jsonResponse({ version: "1.1.1" }))
    await expect(client.ensureVersionCompatible()).resolves.toBeUndefined()
  })

  it("版本 API 返回 404 时抛 VersionMismatchError", async () => {
    const { client } = clientWithVersionResponse(new Response("Not Found", { status: 404 }))
    await expect(client.ensureVersionCompatible()).rejects.toBeInstanceOf(VersionMismatchError)
  })

  it("网络不可达时抛连接错误而非版本错误（后端没启动 ≠ 版本不匹配）", async () => {
    const { client } = clientWithVersionResponse(new TypeError("Network request failed"))
    const rejection = expect(client.ensureVersionCompatible()).rejects
    await rejection.not.toBeInstanceOf(VersionMismatchError)
    await expect(client.ensureVersionCompatible()).rejects.toThrow(/无法连接到 Server/)
  })

  it("成功结果只探测一次，不逐请求重复", async () => {
    const { client, fetchImpl } = clientWithVersionResponse(jsonResponse({ version: "1.1.1" }))
    await client.ensureVersionCompatible()
    await client.ensureVersionCompatible()
    await client.ensureVersionCompatible()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("失败的探测不缓存，下次调用会重试", async () => {
    const { client, fetchImpl } = clientWithVersionResponse(new TypeError("boom"))
    await expect(client.ensureVersionCompatible()).rejects.toThrow()
    await expect(client.ensureVersionCompatible()).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("切换 baseUrl 后重新握手（换了一台 Server）", async () => {
    const { client, fetchImpl } = clientWithVersionResponse(jsonResponse({ version: "1.1.1" }))
    await client.ensureVersionCompatible()
    client.setBaseUrl("https://other.example.com")
    await client.ensureVersionCompatible()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("REST 请求不带 SDK 版本标头（版本校验只在 socket 握手做）", async () => {
    const calls: RequestInit[] = []
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(init)
      return jsonResponse({ version: "1.1.1" })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: "pat-test",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await client.ensureVersionCompatible()
    const headers = new Headers(calls[0].headers)
    expect(headers.get("X-Blade-SDK")).toBeNull()
  })
})
