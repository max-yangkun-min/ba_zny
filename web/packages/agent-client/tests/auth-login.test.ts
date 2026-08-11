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

  it("SDK 自己关窗后，慢速换取令牌仍算成功", async () => {
    vi.useFakeTimers()
    const { login, popup, sendSuccess, releaseToken } = startLogin()

    sendSuccess()
    expect(popup.close).toHaveBeenCalledOnce()

    // 换取令牌慢到远超原先「关窗后 400ms」的判定窗口
    await vi.advanceTimersByTimeAsync(5_000)
    releaseToken()

    await expect(login).resolves.toEqual({ token: "sk-blade-v3-slow", user: undefined })
  })

  it("完成页先自行关窗、回调迟到时，慢速换取令牌仍算成功", async () => {
    vi.useFakeTimers()
    const { login, popup, sendSuccess, releaseToken } = startLogin()

    // 完成页 350ms 后自己关窗，此时主页面还没收到回调消息
    popup.closed = true
    // 关窗监视已经 tick 到，并排好了「判定为用户放弃」的定时器
    await vi.advanceTimersByTimeAsync(600)

    sendSuccess()
    await vi.advanceTimersByTimeAsync(5_000)
    releaseToken()

    await expect(login).resolves.toEqual({ token: "sk-blade-v3-slow", user: undefined })
  })

  it("用户手动关窗且没有回调时，仍判定为未完成授权", async () => {
    vi.useFakeTimers()
    const { login, popup, json } = startLogin()
    const settled = login.catch((error: Error) => error)

    popup.closed = true
    await vi.advanceTimersByTimeAsync(1_000)

    expect(json).not.toHaveBeenCalled()
    expect(await settled).toEqual(new Error("登录窗口已关闭，未完成授权。"))
  })
})

/** 起一个弹窗登录，并把弹窗、回调与换取令牌的时机交给测试自己控制。 */
function startLogin() {
  let onMessage: ((event: MessageEvent) => void) | undefined
  const popup = {
    closed: false,
    close: vi.fn(() => {
      popup.closed = true
    }),
    location: { replace: vi.fn() },
  }
  vi.stubGlobal("window", {
    location: { origin: "http://testserver:23000" },
    screen: { width: 1440, height: 900 },
    open: vi.fn(() => popup),
    addEventListener: vi.fn((name: string, listener: EventListener) => {
      if (name === "message") onMessage = listener as (event: MessageEvent) => void
    }),
    removeEventListener: vi.fn(),
  })

  let releaseToken: (() => void) | undefined
  const json = vi.fn(
    () =>
      new Promise((resolve) => {
        releaseToken = () => resolve({ access_token: "sk-blade-v3-slow" })
      }),
  )
  const client = {
    options: { baseUrl: "http://testserver:8020" },
    json,
  } as unknown as BladeClient

  const login = loginWithPopup(client)
  const state = new URL(popup.location.replace.mock.calls[0][0]).searchParams.get("state")

  return {
    login,
    popup,
    json,
    releaseToken: () => releaseToken?.(),
    sendSuccess: () =>
      onMessage?.({
        origin: "http://testserver:8020",
        source: popup,
        data: {
          type: "blade-agent:sdk-auth",
          version: 1,
          status: "success",
          state,
          code: "authorization-code",
        },
      } as unknown as MessageEvent),
  }
}

describe("授权失败时的窗口与文案", () => {
  it("失败不关窗，并把错误码翻成能照着做的话", async () => {
    let onMessage: ((event: MessageEvent) => void) | undefined
    const popup = { closed: false, close: vi.fn(), location: { replace: vi.fn() } }
    vi.stubGlobal("window", {
      location: { origin: "http://testserver:23000" },
      screen: { width: 1440, height: 900 },
      open: vi.fn(() => popup),
      addEventListener: vi.fn((name: string, listener: EventListener) => {
        if (name === "message") onMessage = listener as (event: MessageEvent) => void
      }),
      removeEventListener: vi.fn(),
    })
    const client = { options: { baseUrl: "http://testserver:8020" }, json: vi.fn() } as unknown as BladeClient

    const login = loginWithPopup(client)
    const state = new URL(popup.location.replace.mock.calls[0][0]).searchParams.get("state")
    onMessage?.({
      origin: "http://testserver:8020",
      source: popup,
      data: { type: "blade-agent:sdk-auth", version: 1, status: "error", state, error: "pat_unavailable" },
    } as unknown as MessageEvent)

    await expect(login).rejects.toThrow(/重新登录 Blade/)
    // 授权页那一屏写了原因和下一步，关掉之后用户手里只剩一个错误码
    expect(popup.close).not.toHaveBeenCalled()
  })
})
