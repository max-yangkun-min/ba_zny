// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/agent", () => ({
  buildHtmlElementSelectionContext: vi.fn(),
  getAuthedUrl: (path: string) => path,
  useSessionStore: (selector: (state: { activeSessionId: string }) => unknown) =>
    selector({ activeSessionId: "session-1" }),
  useUiBridgeStore: (selector: (state: { addPendingContext: () => void }) => unknown) =>
    selector({ addPendingContext: vi.fn() }),
}))

vi.mock("@/agent/lib/use-resource-iframe-bridge", () => ({
  useResourceIframeBridge: () => ({ onLoad: vi.fn() }),
}))

import { HtmlPreview } from "./HtmlPreview"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("HtmlPreview app entry handoff", () => {
  it("guides Vite app entries to the running preview without offering a blank new window", async () => {
    const onOpenApplicationPreview = vi.fn()
    await act(async () => {
      root.render(
        <HtmlPreview
          content='<script type="module" src="/src/main.tsx"></script>'
          filePath="index.html"
          onOpenApplicationPreview={onOpenApplicationPreview}
        />,
      )
    })

    expect(container.textContent).toContain("请在运行预览中查看页面")
    expect(container.textContent).toContain("打开运行预览")
    expect(container.textContent).not.toContain("新窗口")
    expect(container.querySelector("iframe")).toBeNull()

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button:last-child")?.click()
    })
    expect(onOpenApplicationPreview).toHaveBeenCalledOnce()
  })

  it("keeps the existing preview and new-window action for static HTML", async () => {
    await act(async () => {
      root.render(<HtmlPreview content="<main>静态页面</main>" filePath="report.html" />)
    })

    expect(container.querySelector("iframe")).not.toBeNull()
    expect(container.textContent).toContain("新窗口")
    expect(container.textContent).not.toContain("打开运行预览")
  })
})
