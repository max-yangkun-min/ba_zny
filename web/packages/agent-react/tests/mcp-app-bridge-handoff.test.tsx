import { cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { McpAppFrame } from "../src/components/McpAppFrame"

beforeEach(() => {
  for (const name of ["show", "showModal", "close"]) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: vi.fn() })
  }
})

afterEach(() => {
  cleanup()
})

it("waits for the previous AppBridge to close before connecting a new bridge on a reused iframe", async () => {
  const posted: unknown[] = []
  const view = render(<McpAppFrame html="<p>App A</p>" resourceMeta={{}} />)
  const iframe = view.getByTitle("工具界面") as HTMLIFrameElement
  await waitFor(() => expect(iframe.getAttribute("srcdoc")).toContain("App A"))

  const contentWindow = iframe.contentWindow!
  const postMessageSpy = vi.spyOn(contentWindow, "postMessage").mockImplementation((msg: unknown) => {
    posted.push(msg)
  })

  // Initialize App A over the real ext-apps AppBridge + PostMessageTransport.
  window.dispatchEvent(
    new MessageEvent("message", {
      source: contentWindow,
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "ui/initialize",
        params: {
          protocolVersion: "2026-01-26",
          appInfo: { name: "AppA", version: "1.0.0" },
          appCapabilities: {},
        },
      },
    }),
  )
  await waitFor(() =>
    expect(posted.filter((m) => (m as { id?: number }).id === 1)).toHaveLength(1),
  )

  // Switch to App B on the same iframe without replying to App A's ui/resource-teardown.
  posted.length = 0
  view.rerender(<McpAppFrame html="<p>App B</p>" resourceMeta={{}} />)
  // App A's teardown request was sent; App B must NOT load until App A's bridge closes.
  await waitFor(() =>
    expect(posted.some((m) => (m as { method?: string }).method === "ui/resource-teardown")).toBe(true),
  )
  expect(iframe.getAttribute("srcdoc")).toBeNull()

  // Once the 300ms teardown timeout completes and closes bridge A, bridge B connects and loads App B.
  await waitFor(
    () => expect(iframe.getAttribute("srcdoc")).toContain("App B"),
    { timeout: 1500 },
  )

  // Send a single ui/initialize for App B and verify ONLY bridge B replies (no double response).
  posted.length = 0
  window.dispatchEvent(
    new MessageEvent("message", {
      source: contentWindow,
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "ui/initialize",
        params: {
          protocolVersion: "2026-01-26",
          appInfo: { name: "AppB", version: "1.0.0" },
          appCapabilities: {},
        },
      },
    }),
  )
  await waitFor(() =>
    expect(posted.filter((m) => (m as { id?: number }).id === 2)).toHaveLength(1),
  )
  // Give a brief tick to ensure no second stale bridge response arrives.
  await new Promise((resolve) => window.setTimeout(resolve, 50))
  expect(posted.filter((m) => (m as { id?: number }).id === 2)).toHaveLength(1)

  postMessageSpy.mockRestore()
})
