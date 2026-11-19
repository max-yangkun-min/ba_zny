import { afterEach, expect, it, vi } from "vitest"
import type { ProviderTool, ProviderToolResult } from "../src/tool-provider"
import { BladeClient } from "../src/blade-client"
class Socket extends EventTarget {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 0
  sent: Array<{ id?: string; method?: string; error?: { code: number; message: string }; params?: Record<string, unknown>; result?: { tools?: Array<Omit<ProviderTool, "handler">>; content?: ProviderToolResult["content"] } }> = []
  constructor(readonly url: URL, readonly protocols: string[]) { super(); Socket.instances.push(this) }
  send(text: string) { this.sent.push(JSON.parse(text)) }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")) }
  receive(message: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ jsonrpc: "2.0", ...message }) })) }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")) }
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); Socket.instances = [] })
function setup(handler = vi.fn<ProviderTool["handler"]>(async () => ({ content: [{ type: "text" as const, text: "ok" }] })), onError?: (error: Error) => void) {
  vi.stubGlobal("WebSocket", Socket)
  const client = new BladeClient({ baseUrl: "http://ba.internal:8020", token: "owner-token", tokenStorage: "memory" })
  const provider = client.connectToolProvider({ providerId: "pa-main", capability: "source-secret-123456", onError, tools: [{ name: "publish", inputSchema: { type: "object" }, handler }] })
  const socket = Socket.instances[0]!
  return { client, provider, socket, handler }
}
it("uses ws on HTTP, authenticates explicitly, and waits for registration", async () => {
  const s = setup()
  try {
    expect(String(s.socket.url)).toBe("ws://ba.internal:8020/api/app-tools/connect")
    const ready = vi.fn(); const waiting = s.provider.ready().then(ready)
    s.socket.open()
    expect(s.socket.protocols).toEqual(["blade-rpc", "blade-bearer.b3duZXItdG9rZW4"])
    expect(s.socket.sent[0]?.params).toEqual({ providerId: "pa-main", capability: "source-secret-123456", tools: [{ name: "publish", inputSchema: { type: "object" } }] })
    expect(ready).not.toHaveBeenCalled()
    s.socket.receive({ id: "register", result: { registered: true } }); await waiting
    s.socket.receive({ id: "list", method: "tools/list", params: {} })
    expect(s.socket.sent.at(-1)?.result?.tools?.[0]).toEqual({ name: "publish", inputSchema: { type: "object" } })
    s.socket.receive({ id: "call", method: "tools/call", params: { name: "publish", arguments: { content: "hello" }, sessionId: "ba-session", executionId: "run-one", requestId: "request-one", toolCallId: "tool-one" } })
    await vi.waitFor(() => expect(s.socket.sent.at(-1)?.id).toBe("call"))
    expect(s.handler).toHaveBeenCalledWith({ content: "hello" }, expect.objectContaining({ sessionId: "ba-session", executionId: "run-one", requestId: "request-one", toolCallId: "tool-one" }))
    expect(s.socket.sent.at(-1)?.result?.content?.[0]?.text).toBe("ok")
  } finally { s.provider.dispose() }
})
it("disconnect aborts active work and reconnect never replays it", async () => {
  vi.useFakeTimers()
  let signal: AbortSignal | undefined
  const handler = vi.fn((_args: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal }) => new Promise<ProviderToolResult>(resolve => {
    signal = context.signal
    signal!.addEventListener("abort", () => resolve({ content: [] }))
  }))
  const s = setup(handler)
  s.socket.open(); s.socket.receive({ id: "register", result: { registered: true } })
  s.socket.receive({ id: "call", method: "tools/call", params: { name: "publish", arguments: {}, sessionId: "session" } })
  s.socket.close(); expect(signal?.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(500)
  const next = Socket.instances[1]!
  next.open(); next.receive({ id: "register", result: { registered: true } })
  expect(handler).toHaveBeenCalledTimes(1); expect(next.sent).toHaveLength(1)
  s.provider.dispose(); await vi.advanceTimersByTimeAsync(30_000); expect(Socket.instances).toHaveLength(2)
})

it("keeps the direct socket alive and redacts handler errors", async () => {
  vi.useFakeTimers()
  const s = setup(vi.fn<ProviderTool["handler"]>(async () => {
    throw new Error(`could not save owner-token source-secret-123456 Bearer other-token ${"x".repeat(600)}`)
  }))
  try {
    s.socket.open()
    s.socket.receive({ id: "register", result: { registered: true } })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(s.socket.sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "ping" })
    s.socket.receive({ method: "pong" })
    s.socket.receive({ id: "call", method: "tools/call", params: { name: "publish", arguments: {}, sessionId: "session" } })
    await vi.advanceTimersByTimeAsync(0)
    const reply = s.socket.sent.at(-1)!
    expect(reply.error?.code).toBe(-32000)
    expect(reply.error?.message).toHaveLength(500)
    expect(reply.error?.message).toMatch(/^could not save \[redacted\] \[redacted\] \[redacted\]/)
  } finally { s.provider.dispose() }
  await vi.advanceTimersByTimeAsync(20_000)
  expect(s.socket.sent.filter(frame => frame.method === "ping")).toHaveLength(1)
})

it("publishes the declared structured output contract for Code Mode discovery", async () => {
  vi.stubGlobal("WebSocket", Socket)
  const outputSchema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] }
  const client = new BladeClient({ baseUrl: "http://ba.internal:8020", token: "owner-token", tokenStorage: "memory" })
  const provider = client.connectToolProvider({ providerId: "market", capability: "source-secret-123456", tools: [{
    name: "daily", inputSchema: { type: "object" }, outputSchema, annotations: { idempotentHint: true },
    handler: async () => ({ content: [], structuredContent: { count: 1 } }),
  }] })
  try {
    const socket = Socket.instances[0]!
    socket.open(); socket.receive({ id: "register", result: { registered: true } })
    expect(socket.sent[0]?.params?.tools).toEqual([expect.objectContaining({ name: "daily", outputSchema, annotations: { idempotentHint: true } })])
    await provider.ready()
    socket.receive({ id: "list", method: "tools/list", params: {} })
    expect(socket.sent.at(-1)?.result?.tools?.[0]?.outputSchema).toEqual(outputSchema)
    socket.receive({ id: "call", method: "tools/call", params: { name: "daily", arguments: {}, sessionId: "research" } })
    await vi.waitFor(() => expect(socket.sent.at(-1)?.id).toBe("call"))
    expect(socket.sent.at(-1)?.result).toEqual({ content: [], structuredContent: { count: 1 } })
  } finally { provider.dispose() }
})
it("cancellation reaches handler and backend identity changes dispose providers", async () => {
  let signal: AbortSignal | undefined
  const handler = vi.fn((_args: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal }) => new Promise<ProviderToolResult>(resolve => { signal = context.signal; signal!.addEventListener("abort", () => resolve({ content: [] })) }))
  const s = setup(handler)
  s.socket.open(); s.socket.receive({ id: "register", result: { registered: true } })
  s.socket.receive({ id: "call", method: "tools/call", params: { name: "publish", arguments: {}, sessionId: "session" } })
  s.socket.receive({ method: "notifications/cancelled", params: { requestId: "call" } }); expect(signal?.aborted).toBe(true)
  s.client.setBaseUrl("http://other.internal:8020")
  await expect(s.provider.ready()).rejects.toThrow("disposed")
  expect(s.socket.readyState).toBe(3)
})

it("explicit token clearing shadows constructor tokens and closes authenticated providers", async () => {
  const s = setup()
  s.socket.open(); s.socket.receive({ id: "register", result: { registered: true } })
  await s.provider.ready()
  expect(s.client.token).toBe("owner-token")
  s.client.logoutToken()
  expect(s.client.token).toBeNull()
  expect(s.client.hasToken()).toBe(false)
  expect(s.socket.readyState).toBe(3)
  await expect(s.provider.ready()).rejects.toThrow("disposed")
})
it("throwing error listeners cannot stop reconnect or disposal", async () => {
  vi.useFakeTimers()
  const onError = vi.fn(() => { throw new Error("consumer failure") })
  const s = setup(undefined, onError)
  s.socket.open(); s.socket.receive({ id: "register", result: { registered: true } })
  expect(() => s.socket.close()).not.toThrow()
  expect(onError).toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(500)
  expect(Socket.instances).toHaveLength(2)
  expect(() => s.provider.dispose()).not.toThrow()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(Socket.instances).toHaveLength(2)
})

it("keeps the same deployment path prefix as REST when connecting providers", () => {
  vi.stubGlobal("WebSocket", Socket)
  const client = new BladeClient({ baseUrl: "https://host.example/blade", token: "token", tokenStorage: "memory" })
  const provider = client.connectToolProvider({ providerId: "pa", capability: "source-secret-123456", tools: [] })
  try { expect(String(Socket.instances[0]!.url)).toBe("wss://host.example/blade/api/app-tools/connect") }
  finally { provider.dispose() }
})

it("explicit clearing also closes providers after a dynamic token getter became empty", async () => {
  vi.stubGlobal("WebSocket", Socket)
  let token: string | null = "owner-token"
  const client = new BladeClient({ baseUrl: "http://ba.internal:8020", token: () => token, tokenStorage: "memory" })
  const provider = client.connectToolProvider({ providerId: "pa", capability: "source-secret-123456", tools: [] })
  const socket = Socket.instances[0]!
  socket.open(); socket.receive({ id: "register", result: { registered: true } }); await provider.ready()
  token = null; client.setToken(null)
  expect(socket.readyState).toBe(3)
  await expect(provider.ready()).rejects.toThrow("disposed")
})

it("reads execution Context over the existing provider channel with original input identity and consumed source state", async () => {
  vi.stubGlobal("WebSocket", Socket)
  const getContext = vi.fn<NonNullable<import("../src/tool-provider").ToolProviderOptions["getContext"]>>(async () => [{ id: "memory", label: "业务资料", content: "latest", update_format: "diff" }])
  const client = new BladeClient({ baseUrl: "http://ba.internal", token: "owner-token", tokenStorage: "memory" })
  const provider = client.connectToolProvider({ providerId: "pa", capability: "context-capability-123", tools: [], getContext })
  try {
    const socket = Socket.instances[0]!
    socket.open(); socket.receive({ id: "register", result: { registered: true } })
    await provider.ready()
    socket.receive({ id: "context-one", method: "context/read", params: { sessionId: "session", executionId: "execution", requestId: "input", receivedAt: "2026-11-12T00:00:00Z", timeZone: "Asia/Shanghai", arguments: { revision: 1 }, previous: { events: { through: 4 } } } })
    await vi.waitFor(() => expect(socket.sent.at(-1)?.id).toBe("context-one"))
    expect(getContext).toHaveBeenCalledWith({ revision: 1 }, expect.objectContaining({ sessionId: "session", executionId: "execution", requestId: "input", receivedAt: "2026-11-12T00:00:00Z", timeZone: "Asia/Shanghai", previous: { events: { through: 4 } }, signal: expect.any(AbortSignal) }))
    expect(socket.sent.at(-1)?.result).toEqual({ attachments: [{ id: "memory", label: "业务资料", content: "latest", update_format: "diff" }] })
  } finally { provider.dispose() }
})
