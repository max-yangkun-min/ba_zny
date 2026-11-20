// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import type { PreviewTarget } from "@/agent"
import { resourceBridgeDispatch } from "@/agent/lib/resource-bridge"
import { ManualHtmlPreview } from "./ManualHtmlPreview"
import { HtmlPreview } from "./HtmlPreview"
import { SessionFilePreview } from "./SessionFilePreview"
import { resolveSessionFilePreviewTarget } from "@/agent/lib/session-file-preview"

vi.mock("@/agent", () => ({
  getAuthedUrl: (path: string) => path,
  useSessionStore: () => "s1",
  composerChannels: {},
  buildHtmlElementSelectionContext: vi.fn(),
}))

vi.mock("@/agent/lib/resource-bridge", () => ({ resourceBridgeDispatch: vi.fn() }))
vi.mock("@/agent/stores/session-store", () => ({ useSessionStore: () => "s1" }))
vi.mock("@/agent/stores/chat-store", () => ({ useChatStore: () => false }))
vi.mock("@/agent/stores/ui-store", () => ({ useUiStore: () => "light", resolveEffectiveTheme: () => "light" }))
vi.mock("@/agent/devtools/bridge-devtools/tap", () => ({
  registerBridgeIframe: () => () => {},
  tapBridgeEvent: vi.fn(),
}))

vi.mock("@/agent/lib/session-file-preview", () => ({ resolveSessionFilePreviewTarget: vi.fn() }))

it("引用打开时才读取当前文件，切换后旧响应不会覆盖新文件", async () => {
  vi.useFakeTimers()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  let resolveOld!: (target: PreviewTarget) => void
  vi.mocked(resolveSessionFilePreviewTarget)
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve }))
    .mockResolvedValueOnce({ type: "html", key: "new.html", content: "latest file content" })
  const show = async (path: string) => {
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        <SessionFilePreview target={{ type: "resource-file", key: path, content: path, bridgeSessionId: "s1" }}>
          {(file) => <p>{file.content}</p>}
        </SessionFilePreview>
      </QueryClientProvider>,
    ))
  }
  try {
    expect(resolveSessionFilePreviewTarget).not.toHaveBeenCalled()
    await show("old.html")
    expect(resolveSessionFilePreviewTarget).toHaveBeenCalledWith("s1", "old.html")
    await show("new.html")
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(container.textContent).toContain("latest file content")
    await act(async () => resolveOld({ type: "html", key: "old.html", content: "stale content" }))
    expect(container.textContent).toContain("latest file content")
    expect(container.textContent).not.toContain("stale content")
  } finally {
    await act(async () => root.unmount())
    container.remove()
    queryClient.clear()
    vi.useRealTimers()
  }
})

it("同路径 HTML 更新保留 iframe，点击刷新才重读并保留交互桥接", async () => {
  vi.useFakeTimers()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  vi.mocked(resolveSessionFilePreviewTarget).mockReset()
    .mockResolvedValueOnce({ type: "html", key: "report.html", servePath: "report.html", content: "<p>one</p>" })
    .mockResolvedValueOnce({ type: "html", key: "report.html", servePath: "report.html", content: "<p>two</p>" })
  const show = async (revision: number) => {
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}>
        <ManualHtmlPreview target={{ type: "resource-file", key: "report.html", content: "report.html", bridgeSessionId: "s1", revision }}>
          {(displayed) => <SessionFilePreview target={displayed}>
            {(file) => <HtmlPreview content={file.content} filePath={file.servePath} revision={file.revision} bridgeSessionId={file.bridgeSessionId} />}
          </SessionFilePreview>}
        </ManualHtmlPreview>
      </QueryClientProvider>,
    ))
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  }
  try {
    await show(1)
    expect(container.querySelector("iframe")?.getAttribute("src")).toContain("_r=1")
    const originalFrame = container.querySelector("iframe")
    await show(2)
    expect(container.querySelector("iframe")).toBe(originalFrame)
    expect(originalFrame?.getAttribute("src")).toContain("_r=1")
    expect(resolveSessionFilePreviewTarget).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("文件有更新")
    const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent === "刷新")!
    await act(async () => refresh.click())
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(container.querySelector("iframe")?.getAttribute("src")).not.toBe(originalFrame?.getAttribute("src"))
    expect(container.textContent).not.toContain("文件有更新")
    expect(resolveSessionFilePreviewTarget).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain("原文")
    expect(container.textContent).not.toContain("源码")
    const iframe = container.querySelector("iframe")!
    const postMessage = vi.spyOn(iframe.contentWindow!, "postMessage")
    await act(async () => iframe.dispatchEvent(new Event("load")))
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      __resourceBridge: true, event: "theme", payload: expect.objectContaining({ theme: "light" }),
    }), "*")
    for (const action of ["addContext", "appendInput", "sendMessage"]) {
      const payload = { content: "report", label: "报告", text: "继续" }
      await act(async () => window.dispatchEvent(new MessageEvent("message", {
        source: iframe.contentWindow,
        data: { __resourceBridge: true, action, payload },
      })))
      expect(resourceBridgeDispatch).toHaveBeenLastCalledWith({
        sessionId: "s1", activeSessionId: "s1", isStreaming: false, action, payload,
      })
    }
    vi.mocked(resourceBridgeDispatch).mockClear()
    await act(async () => window.dispatchEvent(new MessageEvent("message", {
      source: window,
      data: { __resourceBridge: true, action: "sendMessage" },
    })))
    expect(resourceBridgeDispatch).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    queryClient.clear()
    vi.useRealTimers()
  }
})
