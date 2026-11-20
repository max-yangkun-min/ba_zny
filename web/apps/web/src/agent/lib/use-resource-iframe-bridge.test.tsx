// @vitest-environment jsdom
import { act, useRef } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
vi.mock("../runtime/use-agent-session", () => ({ useSessionState: () => false }))
vi.mock("../stores/session-store", () => ({ useSessionStore: (select: (state: { activeSessionId: string }) => unknown) => select({ activeSessionId: "session" }) }))
vi.mock("../devtools/bridge-devtools/tap", () => ({ registerBridgeIframe: () => () => {}, tapBridgeEvent: vi.fn() }))
vi.mock("./resource-bridge", () => ({ resourceBridgeDispatch: vi.fn() }))
import { useResourceIframeBridge } from "./use-resource-iframe-bridge"

it("posts the applied style and mode on load and subsequent document changes", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  function Harness() {
    const frame = useRef<HTMLIFrameElement>(null)
    const bridge = useResourceIframeBridge({ iframeRef: frame, sessionId: "session", ui: { target: "preview", height: 300 } })
    return <iframe title="资源" ref={frame} onLoad={bridge.onLoad} />
  }
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Harness />))
    const frame = container.querySelector("iframe")!
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    await act(async () => frame.dispatchEvent(new Event("load")))
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ payload: { theme: "light", styleTheme: "default" } }), "*")
    await act(async () => {
      document.documentElement.dataset.styleTheme = "military"
      document.documentElement.dataset.theme = "dark"
    })
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ payload: { theme: "dark", styleTheme: "military" } }), "*")
  } finally {
    await act(async () => root.unmount())
    container.remove()
    document.documentElement.removeAttribute("data-style-theme")
    document.documentElement.removeAttribute("data-theme")
  }
})
