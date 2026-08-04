import { afterEach, describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

function stubPage(hostname: string, port = "21120", protocol = "http:") {
  const authority = `${hostname}${port ? `:${port}` : ""}`
  vi.stubGlobal("window", {
    location: {
      hostname,
      protocol,
      href: `${protocol}//${authority}/`,
      origin: `${protocol}//${authority}`,
    },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("浏览器里的 baseUrl 校验", () => {
  it("沙盒内部地址当场报错，不去猜一个可能对的地址", () => {
    stubPage("192.168.130.22")

    expect(() => new BladeClient({ baseUrl: "http://host.docker.internal:8020" })).toThrow(
      /浏览器打不开/,
    )
  })

  it.each([
    "https://blade.example.com",
    "http://192.168.130.22:8020",
    // 本机开发就该用 localhost，不是配置错误。
    "http://localhost:8020",
    "http://127.0.0.1:8020",
  ])("其余地址原样保留：%s", (baseUrl) => {
    stubPage("192.168.130.22")

    expect(new BladeClient({ baseUrl }).options.baseUrl).toBe(baseUrl)
  })

  it("空地址仍回退到当前页面 origin", () => {
    stubPage("192.168.130.22")

    expect(new BladeClient({ baseUrl: "" }).options.baseUrl).toBe("http://192.168.130.22:21120")
  })

  it("非浏览器环境不校验：沙盒里的 Node SDK 就该用这个地址", () => {
    expect(new BladeClient({ baseUrl: "http://host.docker.internal:8020" }).options.baseUrl).toBe(
      "http://host.docker.internal:8020",
    )
  })
})
