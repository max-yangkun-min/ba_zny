// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("@/agent", () => ({
  authApi: { getProviders: async () => ({ providers: [{ name: "casdoor", authorize_url: "/api/auth/login" }] }) },
  useAuthStore: (select: (state: { loading: boolean }) => unknown) => select({ loading: false }),
}))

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
    // 每次重新挂载代表刷新；退出标记仍由当前 URL 提供。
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
