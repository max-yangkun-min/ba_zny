// @vitest-environment jsdom

import type { ComponentType } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 每次用例都用一份全新的模块实例：endpoints / loading 是模块级单例，
// 共享实例会让第二个用例读到第一个用例的结果。
async function loadModule() {
  vi.resetModules()
  return import("./platform-endpoints")
}

let container: HTMLDivElement
let root: Root

function renderProbe(Component: ComponentType) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(<Component />)
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  vi.unstubAllGlobals()
})

describe("平台服务表是响应式的", () => {
  it("服务表到位后消费方自动拿到地址，不需要重新挂载", async () => {
    let releaseEndpoints: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseEndpoints = resolve
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate
        return {
          ok: true,
          json: async () => ({ services: { os: "https://os.example" } }),
        }
      }),
    )

    const { initializePlatformEndpoints, usePlatformServiceUrl } = await loadModule()

    function Probe() {
      const url = usePlatformServiceUrl("os", "/#open-app?id=service-manager")
      return <span>{url ?? "未配置"}</span>
    }
    renderProbe(Probe)
    expect(container.textContent).toBe("未配置")

    const loading = initializePlatformEndpoints()
    await act(async () => {
      releaseEndpoints?.()
      await loading
    })

    expect(container.textContent).toBe("https://os.example/#open-app?id=service-manager")
  })

  it("拿不到服务表时保持未配置，不阻塞也不抛错", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    )

    const { initializePlatformEndpoints, usePlatformServiceUrl, platformServiceUrl } =
      await loadModule()

    function Probe() {
      return <span>{usePlatformServiceUrl("hub") ?? "未配置"}</span>
    }
    renderProbe(Probe)

    await act(async () => {
      await initializePlatformEndpoints()
    })

    expect(container.textContent).toBe("未配置")
    expect(platformServiceUrl("hub")).toBeNull()
  })
})
