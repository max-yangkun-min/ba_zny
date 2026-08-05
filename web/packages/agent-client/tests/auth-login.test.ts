import { afterEach, describe, expect, it, vi } from "vitest"
import type { BladeClient } from "../src/blade-client"
import { loginWithPopup } from "../src/auth-login"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("SDK 弹窗登录", () => {
  it("先监听再导航，并只接受当前唯一弹窗的匹配回调", async () => {
    vi.useFakeTimers()
    let onMessage: ((event: MessageEvent) => void) | undefined
    const popup = {
      closed: false,
      close: vi.fn(),
      location: { replace: vi.fn() },
    }
    const open = vi.fn(() => popup)
    const addEventListener = vi.fn((name: string, listener: EventListener) => {
      if (name === "message") onMessage = listener as (event: MessageEvent) => void
    })
    vi.stubGlobal("window", {
      location: { origin: "http://testserver:23000" },
      screen: { width: 1440, height: 900 },
      open,
      addEventListener,
      removeEventListener: vi.fn(),
    })

    const json = vi.fn(async () => ({
      access_token: "sk-blade-v3-test",
      user: { id: "sdk-user" },
    }))
    const client = {
      options: { baseUrl: "http://testserver:8020" },
      json,
    } as unknown as BladeClient

    const login = loginWithPopup(client)

    expect(open).toHaveBeenCalledWith(
      "about:blank",
      expect.stringMatching(/^blade-sdk-login-[0-9a-f]{48}$/),
      expect.any(String),
    )
    expect(addEventListener).toHaveBeenCalledWith("message", expect.any(Function))
    expect(popup.location.replace).toHaveBeenCalledOnce()
    const authorizeUrl = new URL(popup.location.replace.mock.calls[0][0])
    const state = authorizeUrl.searchParams.get("state")
    expect(authorizeUrl.pathname).toBe("/api/auth/sdk/authorize")
    expect(authorizeUrl.searchParams.get("client_origin")).toBe("http://testserver:23000")
    expect(state).toMatch(/^[0-9a-f]{48}$/)

    const callback = {
      type: "blade-agent:sdk-auth",
      version: 1,
      status: "success",
      state,
      code: "authorization-code",
    }
    onMessage?.({
      origin: "http://testserver:8020",
      source: {},
      data: callback,
    } as MessageEvent)
    expect(json).not.toHaveBeenCalled()

    // callback payload 可演进；只要 type/state/code 契约仍成立就应保持兼容。
    onMessage?.({
      origin: "http://testserver:8020",
      source: popup,
      data: { ...callback, version: 2 },
    } as unknown as MessageEvent)

    await expect(login).resolves.toEqual({
      token: "sk-blade-v3-test",
      user: { id: "sdk-user" },
    })
    expect(json).toHaveBeenCalledWith("POST", "/api/auth/sdk/token", {
      code: "authorization-code",
      state,
      client_origin: "http://testserver:23000",
    })
  })
})
