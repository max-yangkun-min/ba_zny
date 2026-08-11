import { describe, expect, it, vi } from "vitest"
import type { BladeClient } from "../src/blade-client"
import { AuthResource } from "../src/resources/auth"

describe("服务端换取 PAT", () => {
  it("按后端字段名提交，并自己补上 Origin 头", async () => {
    const jsonFromInit = vi.fn(async () => ({ access_token: "sk-blade-v3-test" }))
    const client = { jsonFromInit } as unknown as BladeClient

    const result = await new AuthResource(client).exchangeCode({
      code: "one-time-code",
      state: "state-value",
      clientOrigin: "http://192.168.1.9:5173",
    })

    expect(result.access_token).toBe("sk-blade-v3-test")
    const [path, init] = jsonFromInit.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe("/api/auth/sdk/token")
    expect(init.method).toBe("POST")
    // 浏览器会自动带 Origin，服务端不会；缺了后端报 missing_request_origin
    expect(init.headers).toEqual({ Origin: "http://192.168.1.9:5173" })
    // 后端要的是蛇形 client_origin，不是 clientOrigin
    expect(JSON.parse(String(init.body))).toEqual({
      code: "one-time-code",
      state: "state-value",
      client_origin: "http://192.168.1.9:5173",
    })
  })
})
