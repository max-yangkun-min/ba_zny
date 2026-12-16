// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("@/agent", () => ({
  authApi: { getProviders: async () => ({ providers: [{ name: "casdoor", authorize_url: "/api/auth/login" }] }) },
  useAuthStore: (select: (state: { loading: boolean }) => unknown) => select({ loading: false }),
}))

vi.mock("@/agent/api/client", () => ({ apiFetch: vi.fn(), apiFetchResponse: vi.fn() }))

import { LoginPage } from "./LoginPage"

afterEach(() => vi.unstubAllGlobals())

it.each([true, false])("主动退出=%s，刷新后只在普通访问时自动登录", async (loggedOut) => {
  const location = {
    origin: "http://localhost",
    pathname: "/login",
    search: loggedOut ? "?logged_out=1" : "",
    href: "http://localhost/login",
  }
  vi.stubGlobal("window", { location })
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => root.render(<LoginPage />))
    if (loggedOut) {
      expect(location.href).toBe("http://localhost/login")
      const button = container.querySelector("button")!
      expect(button.textContent).toContain("统一登录")
      await act(async () => button.click())
    }
    expect(new URL(location.href).pathname).toBe("/api/auth/login")
    expect(new URL(location.href).searchParams.get("next")).toBe("http://localhost")
  } finally {
    act(() => root.unmount())
  }
})

it("嵌在父页面里认不到人时不跳去授权地址", async () => {
  const location = {
    origin: "http://localhost",
    pathname: "/",
    search: "?iframe=1",
    href: "http://localhost/?iframe=1",
  }
  vi.stubGlobal("window", { location, parent: window })
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => root.render(<LoginPage />))
    expect(location.href).toBe("http://localhost/?iframe=1")
    expect(container.querySelector("button")?.textContent).toContain("统一登录")
  } finally {
    act(() => root.unmount())
  }
})

it.each([true, false])('桌面主动退出=%s，自动和手动入口都交给主进程并可取消', async loggedOut => {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  const desktop = { startLogin: vi.fn(() => promise), cancelLogin: vi.fn(async () => resolve()) }
  const location = { origin: 'http://localhost', pathname: '/login', search: loggedOut ? '?logged_out=1' : '', href: 'http://localhost/login' }
  vi.stubGlobal('window', { location, desktop })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(<LoginPage />))
    if (loggedOut) await act(async () => container.querySelector('button')!.click())
    expect(desktop.startLogin).toHaveBeenCalledTimes(1)
    expect(location.href).toBe('http://localhost/login')
    expect(container.querySelector('button')!.disabled).toBe(true)
    const cancel = [...container.querySelectorAll('button')].find(button => button.textContent === '取消登录')!
    await act(async () => cancel.click())
    expect(desktop.cancelLogin).toHaveBeenCalledTimes(1)
    expect(container.querySelector('button')!.disabled).toBe(false)
  } finally { act(() => root.unmount()); await Promise.resolve() }
})
