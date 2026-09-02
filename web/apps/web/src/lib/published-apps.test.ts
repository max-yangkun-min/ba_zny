import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolveAppUrl, resolveMarketServiceUrl } from "@/lib/published-apps"

beforeEach(() => {
  vi.stubGlobal("window", { location: { hostname: "test-host" } })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe("resolveAppUrl", () => {
  it("把 {HOST} 占位符替换成当前 hostname", () => {
    expect(resolveAppUrl("http://{HOST}:30500/")).toBe("http://test-host:30500/")
    expect(resolveAppUrl("http://10.0.0.5:8080/")).toBe("http://10.0.0.5:8080/")
  })
})

describe("resolveMarketServiceUrl", () => {
  it("public_url 优先；回环地址换成当前 hostname；其余原样", () => {
    expect(resolveMarketServiceUrl("http://127.0.0.1:9000/", "https://app.example.com")).toBe(
      "https://app.example.com",
    )
    expect(resolveMarketServiceUrl("http://127.0.0.1:9000/", "")).toBe("http://test-host:9000/")
    expect(resolveMarketServiceUrl("http://192.168.1.9:9000/x", "")).toBe(
      "http://192.168.1.9:9000/x",
    )
    expect(resolveMarketServiceUrl("not a url", "")).toBe("not a url")
  })
})
