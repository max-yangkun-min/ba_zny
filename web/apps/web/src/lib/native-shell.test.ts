// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"

type AppStateCallback = (state: { isActive: boolean }) => void

afterEach(() => {
  Reflect.deleteProperty(window, "Capacitor")
  vi.restoreAllMocks()
})

describe("setupNativeShell", () => {
  it("App 回到前台时发出恢复事件", async () => {
    let callback: AppStateCallback | undefined
    Object.defineProperty(window, "Capacitor", {
      configurable: true,
      value: {
        isNativePlatform: () => true,
        Plugins: {
          App: {
            addListener: (_event: "appStateChange", next: AppStateCallback) => {
              callback = next
            },
          },
        },
      },
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    })
    const { setupNativeShell } = await import("./native-shell")
    const listener = vi.fn()
    window.addEventListener("blade:app-active", listener)

    setupNativeShell()
    callback?.({ isActive: false })
    callback?.({ isActive: true })

    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener("blade:app-active", listener)
  })
})
