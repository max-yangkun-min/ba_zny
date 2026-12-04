import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { BladeClient } from "@blade-hq/agent-client"
import { McpAppCard } from "../src/components/McpAppCard"
import { McpAppFrame } from "../src/components/McpAppFrame"

const bridges = vi.hoisted(() => [] as (AppBridge & { _caps?: unknown; _opts?: unknown; teardownResource: ReturnType<typeof vi.fn> })[])
vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
  AppBridge: class {
    _caps: unknown
    _opts: unknown
    constructor(_client: unknown, _info: unknown, caps: unknown, opts: unknown) {
      this._caps = caps
      this._opts = opts
      bridges.push(this as unknown as (typeof bridges)[number])
    }
    connect = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
    teardownResource = vi.fn().mockResolvedValue({})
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
  await waitFor(() => expect(bridges[0]!.teardownResource).toHaveBeenCalled())
  await waitFor(() => expect(bridges[0]!.close).toHaveBeenCalled())
})

it("shows a connection error after 20 seconds", async () => {
  vi.useFakeTimers()
  const view = render(<McpAppFrame html="<p>App</p>" resourceMeta={{}} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(20000) })
  expect(view.getByRole("alert", { hidden: true }).textContent).toBe("应用连接超时")
})

it("keeps ungranted valid permissions disabled without failing, and rejects malformed permissions", async () => {
  const valid = render(<McpAppFrame html="<p>App</p>" resourceMeta={{ ui: { permissions: { camera: {}, clipboardWrite: {} } } }} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  expect(valid.getByTitle("工具界面").getAttribute("allow")).toBeNull()
  expect((bridges[0]!._caps as Record<string, unknown>).sandbox).toEqual({ permissions: {} })
  valid.unmount()

  const bad = render(<McpAppFrame html="<p>App</p>" resourceMeta={{ ui: { permissions: ["camera"] } }} />)
  await waitFor(() => expect(bad.getByRole("alert", { hidden: true }).textContent).toContain("权限声明无效"))
  expect(bridges).toHaveLength(1)
})

it("declares hostCapabilities from supplied handlers, passes hostContext & toolInfo, and supports wildcard CSP + prefersBorder", async () => {
  document.documentElement.classList.add("dark")
  try {
    const view = render(
      <McpAppFrame
        html="<p>Chart</p>"
        title="Sales"
        toolInfo={{ tool: { name: "sales_chart", title: "Sales", inputSchema: { type: "object" } } }}
        resourceMeta={{
          ui: {
            prefersBorder: false,
            csp: {
              connectDomains: ["https://*.example.com"],
              resourceDomains: ["https://cdn.example.com"],
            },
          },
        }}
        callTool={vi.fn()}
        sendMessage={vi.fn()}
        updateModelContext={vi.fn()}
      />,
    )
    await waitFor(() => expect(bridges).toHaveLength(1))
    const caps = bridges[0]!._caps as Record<string, unknown>
    expect(caps).toMatchObject({
      openLinks: {},
      serverTools: {},
      message: { text: {} },
      updateModelContext: { text: {}, structuredContent: {} },
      sandbox: { permissions: {} },
    })
    const hostContext = (bridges[0]!._opts as { hostContext: Record<string, unknown> }).hostContext
    expect(hostContext.theme).toBe("dark")
    expect(hostContext.styles).toBeTruthy()
    expect(hostContext.toolInfo).toEqual({ tool: { name: "sales_chart", title: "Sales", inputSchema: { type: "object" } } })
    const iframe = view.getByTitle("Sales")
    expect(iframe.getAttribute("srcdoc")).toContain("connect-src https://*.example.com")
    expect(iframe.getAttribute("srcdoc")).toContain("script-src 'unsafe-inline' https://cdn.example.com")
    expect(view.getByLabelText("展开")).toBeTruthy()
    view.unmount()

    const bareWildcard = render(<McpAppFrame html="<p>Bad</p>" resourceMeta={{ ui: { csp: { connectDomains: ["https://*"] } } }} />)
    await waitFor(() => expect(bareWildcard.getByRole("alert", { hidden: true }).textContent).toContain("资源来源无效"))
  } finally {
    document.documentElement.classList.remove("dark")
  }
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
  await waitFor(() => expect(bridges[0]!.close).toHaveBeenCalled())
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

it("supports a custom McpAppTransport without BladeProvider or sessionId", async () => {
  const archive = {
    sourceId: "card-1",
    resourceUri: "ui://demo/card",
    mimeType: "text/html;profile=mcp-app",
    html: "<p>PA App</p>",
    resourceMeta: {},
    plugin: "demo",
    toolInput: { q: "test" },
    toolResult: { content: [{ type: "text", text: "ok" }] },
  }
  let triggerChange: (() => void) | undefined
  const off = vi.fn()
  const transport = {
    getArchive: vi.fn().mockResolvedValue(archive),
    callTool: vi.fn().mockResolvedValue({ response: { content: [{ type: "text", text: "called" }] }, replayed: false }),
    subscribeChanged: vi.fn((listener: () => void) => { triggerChange = listener; return off }),
  }
  const onMessage = vi.fn()
  const view = render(<McpAppCard sourceId="pa-card-1" transport={transport} onMessage={onMessage} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  // Without getContext/updateContext on transport, updateModelContext is omitted from capabilities.
  const caps = bridges[0]!._caps as Record<string, unknown>
  expect(caps.serverTools).toEqual({})
  expect(caps.message).toEqual({ text: {} })
  expect(caps.updateModelContext).toBeUndefined()
  await act(async () => { await bridges[0]!.oninitialized?.({}) })
  expect(bridges[0]!.sendToolInput).toHaveBeenCalledWith({ arguments: archive.toolInput })
  const res = await bridges[0]!.oncalltool?.({ name: "refresh", arguments: { id: 1 } }, { mcpReq: { id: 7, signal: new AbortController().signal } } as never)
  expect(transport.callTool).toHaveBeenCalledWith(expect.objectContaining({ name: "refresh", arguments: { id: 1 } }), expect.any(Object))
  expect(res).toEqual({ content: [{ type: "text", text: "called" }] })
  await bridges[0]!.onmessage?.({ role: "user", content: [{ type: "text", text: "继续分析" }] }, { mcpReq: { id: 8 } } as never)
  expect(onMessage).toHaveBeenCalledWith({ sessionId: "", sourceId: "pa-card-1", label: "demo", content: "继续分析" })
  await act(async () => { triggerChange?.() })
  expect(transport.getArchive).toHaveBeenCalledTimes(3)
  view.unmount()
  expect(off).toHaveBeenCalledOnce()
})

it("rebuilds the bridge when transport changes so old iframes cannot call the new transport", async () => {
  const archive = {
    sourceId: "card-swap",
    resourceUri: "ui://demo/card",
    mimeType: "text/html;profile=mcp-app",
    html: "<p>Swap App</p>",
    resourceMeta: {},
    plugin: "demo",
    toolInput: {},
    toolResult: { content: [] },
  }
  const offA = vi.fn()
  const transportA = {
    getArchive: vi.fn().mockResolvedValue(archive),
    callTool: vi.fn().mockResolvedValue({ response: { content: [] }, replayed: false }),
    subscribeChanged: vi.fn(() => offA),
  }
  const transportB = {
    getArchive: vi.fn().mockResolvedValue(archive),
    callTool: vi.fn().mockResolvedValue({ response: { content: [] }, replayed: false }),
    subscribeChanged: vi.fn(() => vi.fn()),
  }
  const view = render(<McpAppCard sourceId="card-swap" transport={transportA} />)
  await waitFor(() => expect(bridges).toHaveLength(1))
  const firstBridge = bridges[0]!
  await act(async () => { await firstBridge.oninitialized?.({}) })

  view.rerender(<McpAppCard sourceId="card-swap" transport={transportB} />)
  await waitFor(() => expect(offA).toHaveBeenCalledOnce())
  await waitFor(() => expect(bridges).toHaveLength(2))
  // Old bridge callback must reject/throw and never invoke transportB.
  expect(() =>
    firstBridge.oncalltool?.({ name: "x", arguments: {} }, { mcpReq: { id: 1, signal: new AbortController().signal } } as never),
  ).toThrow("应用已关闭")
  expect(transportB.callTool).not.toHaveBeenCalled()
})
