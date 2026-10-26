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
    expect(JSON.parse(String(init.body))).toEqual({
      code: "one-time-code",
      state: "state-value",
      client_origin: "http://192.168.1.9:5173",
    })
  })
})

it.each(['ba', 'pa'] as const)('桌面 %s 原样提交 PKCE 和回调绑定，不冒充 Android', async desktopApp => {
  const jsonFromInit = vi.fn(async () => ({}))
  await new AuthResource({ jsonFromInit } as unknown as BladeClient).exchangeCode({
    code: 'one-time', state: 'state', clientOrigin: 'https://pa.example',
    codeVerifier: 'a'.repeat(43), desktopApp, callbackUri: 'http://127.0.0.1:12345/auth/callback',
  })
  const [, init] = jsonFromInit.mock.calls[0] as unknown as [string, RequestInit]
  expect(JSON.parse(String(init.body))).toEqual({
    code: 'one-time', state: 'state', client_origin: 'https://pa.example',
    code_verifier: 'a'.repeat(43), desktop_app: desktopApp, callback_uri: 'http://127.0.0.1:12345/auth/callback',
  })
})
