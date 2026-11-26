import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { BladeClient } from "@blade-hq/agent-client"
import { McpAppCard } from "../src/components/McpAppCard"
import { McpAppFrame } from "../src/components/McpAppFrame"

const bridges = vi.hoisted(() => [] as AppBridge[])
vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
  AppBridge: class {
    constructor() { bridges.push(this as unknown as AppBridge) }
    connect = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
    sendToolInput = vi.fn().mockResolvedValue(undefined)
    sendToolResult = vi.fn().mockResolvedValue(undefined)
    setHostContext = vi.fn()
    getAppCapabilities = vi.fn()
  },
  PostMessageTransport: class {},
}))
beforeEach(() => {
  bridges.length = 0
  for (const name of ["show", "showModal", "close"]) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: vi.fn() })
  }
})
afterEach(() => { cleanup(); vi.useRealTimers() })

it("injects CSP, keeps an opaque sandbox, and delivers updated input without reconnecting", async () => {
  const resourceMeta = {}
  const input = { arguments: { file: { revision: "first" } } }
  const view = render(<McpAppFrame html="<p>App</p>" resourceMeta={resourceMeta} toolInput={input} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  const iframe = view.getByTitle("工具界面")
  expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms")
  expect(iframe.getAttribute("srcdoc")).toContain("Content-Security-Policy")
  await act(async () => { await bridges[0]!.oninitialized?.({}) })
  expect(bridges[0]!.sendToolInput).toHaveBeenCalledWith(input)
  const next = { arguments: { file: { revision: "second" } } }
  view.rerender(<McpAppFrame html="<p>App</p>" resourceMeta={resourceMeta} toolInput={next} />)
  await waitFor(() => expect(bridges[0]!.sendToolInput).toHaveBeenLastCalledWith(next))
  expect(bridges).toHaveLength(1)
  fireEvent.click(view.getByLabelText("展开"))
  expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalled()
  view.unmount()
  expect(bridges[0]!.close).toHaveBeenCalled()
})

it("shows a connection error after 20 seconds", async () => {
  vi.useFakeTimers()
  const view = render(<McpAppFrame html="<p>App</p>" resourceMeta={{}} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(20000) })
  expect(view.getByRole("alert", { hidden: true }).textContent).toBe("应用连接超时")
})

it("rejects unsupported device permissions before connecting", async () => {
  const view = render(<McpAppFrame html="<p>App</p>" resourceMeta={{ ui: { permissions: { camera: {} } } }} />)
  await waitFor(() => expect(view.getByRole("alert", { hidden: true }).textContent).toContain("设备权限"))
  expect(bridges).toHaveLength(0)
})

it("cards restore the saved view before the latest result and keep refreshing", async () => {
  const archive = { html: "<p>App</p>", resourceMeta: {}, plugin: "demo", previousToolInput: { old: true }, previousToolResult: { content: [] }, toolInput: { latest: true }, toolResult: { isError: true, content: [] } }
  const off = vi.fn()
  let changed: (() => void) | undefined
  const sessions = {
    getMcpApp: vi.fn().mockResolvedValue(archive),
    onMcpAppChanged: vi.fn((_session, _source, listener) => { changed = listener; return off }),
  }
  const view = render(<McpAppCard sessionId="session" sourceId="source" client={{ sessions } as unknown as BladeClient} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  await act(async () => { await bridges[0]!.oninitialized?.({}) })
  expect(bridges[0]!.sendToolInput).toHaveBeenNthCalledWith(1, { arguments: archive.previousToolInput })
  expect(bridges[0]!.sendToolInput).toHaveBeenNthCalledWith(2, { arguments: archive.toolInput })
  expect(bridges[0]!.sendToolResult).toHaveBeenNthCalledWith(1, archive.previousToolResult)
  expect(bridges[0]!.sendToolResult).toHaveBeenNthCalledWith(2, archive.toolResult)
  await act(async () => { changed?.() })
  expect(bridges[0]!.sendToolInput).toHaveBeenCalledTimes(3)
  view.unmount()
  expect(off).toHaveBeenCalledOnce()
})

it("clears the old iframe while the next resource is loading", async () => {
  const resourceMeta = {}
  const view = render(<McpAppFrame html="<p>old document</p>" resourceMeta={resourceMeta} />)
  await waitFor(() => expect(view.getByTitle("工具界面").getAttribute("srcdoc")).toContain("old document"))
  view.rerender(<McpAppFrame resourceMeta={resourceMeta} />)
  expect(view.getByTitle("工具界面").getAttribute("srcdoc")).toBeNull()
  expect(bridges[0]!.close).toHaveBeenCalled()
})


it("keeps the iframe when showing, expanding and closing without native dialog methods", async () => {
  for (const name of ["show", "showModal", "close"]) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: undefined })
  }
  const view = render(<McpAppFrame html="<p>Legacy app</p>" resourceMeta={{}} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  const iframe = view.getByTitle("工具界面")
  const dialog = iframe.closest("dialog")!
  expect(dialog.hasAttribute("open")).toBe(true)
  expect(dialog.style.display).toBe("block")
  fireEvent.click(view.getByLabelText("展开"))
  expect(dialog.getAttribute("aria-modal")).toBe("true")
  expect(view.getByTitle("工具界面")).toBe(iframe)
  fireEvent.keyDown(view.getByLabelText("收起"), { key: "Escape" })
  expect(view.getByLabelText("展开")).toBeTruthy()
  expect(view.getByTitle("工具界面")).toBe(iframe)
  expect(bridges).toHaveLength(1)
})
