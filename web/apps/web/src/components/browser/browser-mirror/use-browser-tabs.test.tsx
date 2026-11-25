// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { expect, it, vi } from "vitest"
import { browserApi } from "./browser-api"
import { useBrowserHealth } from "./use-browser-health"
import { useBrowserTabs } from "./use-browser-tabs"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
vi.mock("./browser-api", () => ({ browserApi: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

it("在接管模式下激活标签失败会提示具体原因", async () => {
  vi.mocked(browserApi).mockImplementation(async (_session, method) => {
    if (method === "POST") throw new Error("该标签页已关闭")
    return { data: [] }
  })

  function TabButton() {
    const health = useBrowserHealth("session")
    const { onUserTabClick } = useBrowserTabs({
      sessionId: "session",
      health,
      followPausedRef: { current: true },
    })
    return <button type="button" onClick={() => onUserTabClick("tab")}>切换标签页</button>
  }

  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    await act(async () => root.render(<TabButton />))
    await act(async () => container.querySelector("button")!.click())
    expect(browserApi).toHaveBeenCalledWith("session", "POST", "/tabs/tab/activate")
    expect(toast.error).toHaveBeenCalledWith("切换标签页失败", { description: "该标签页已关闭" })
  } finally {
    act(() => root.unmount())
  }
})
