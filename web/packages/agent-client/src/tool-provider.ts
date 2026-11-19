import { buildBackendUrl } from "./rest"
import type { ContextAttachment } from "./schemas/context-attachments"
import type { BladeClient } from "./blade-client"

export interface ProviderTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  /** Allows transport retries with identical arguments after uncertain delivery. */
  annotations?: { idempotentHint?: boolean }
  handler: (arguments_: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal; executionId?: string; requestId?: string; toolCallId?: string; innerCallId?: string }) => Promise<ProviderToolResult>
}
export interface ProviderToolResult {
  content: Array<{ type: "text"; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}
export interface ToolProviderOptions {
  /** Stable application-owned ID, preserved across reconnects. */
  providerId: string
  /** Secret bound to the session's mcp_sources bearer_token. */
  capability: string
  tools: ProviderTool[]
  /** Read current business data for a frozen input selection over this same RPC connection. */
  getContext?: (arguments_: Record<string, unknown>, context: { sessionId: string; signal: AbortSignal; executionId?: string; requestId?: string; receivedAt?: string; timeZone?: string; previous?: Record<string, Record<string, unknown>> }) => ContextAttachment[] | Promise<ContextAttachment[]>
  onError?: (error: Error) => void
}
interface Wire {
  jsonrpc: "2.0"
  id?: string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string }
}

/** Backend-only outbound connection. Reconnects registrations, never tool calls. */
export class ToolProvider {
  readonly url: string
  private socket?: WebSocket
  private timer?: ReturnType<typeof setTimeout>
  private registrationTimer?: ReturnType<typeof setTimeout>
  private heartbeat?: ReturnType<typeof setInterval>
  private disposed = false
  private registered = false
  private attempts = 0
  private calls = new Map<string, AbortController>()
  private waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>()
  constructor(private client: BladeClient, private options: ToolProviderOptions, private onDispose: () => void) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(options.providerId) || options.capability.length < 16 || options.capability.length > 4096) throw new Error("Invalid tool provider identity")
    if (new Set(options.tools.map(t => t.name)).size !== options.tools.length || options.tools.length > 256) throw new Error("Duplicate or excessive provider tools")
    this.url = `blade-rpc://${options.providerId}`
    this.open()
  }
  /** Resolves only after BA has authenticated and registered this connection. */
  ready(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Tool provider disposed"))
    if (this.registered) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(waiter); reject(new Error("Tool provider registration timed out")) }, 25_000)
      const waiter = { resolve: () => { clearTimeout(timer); resolve() }, reject: (e: Error) => { clearTimeout(timer); reject(e) } }
      this.waiters.add(waiter)
    })
  }
  reconnect(): void {
    if (this.disposed) return
    clearTimeout(this.timer)
    this.reset()
    this.open()
  }
  private reset(): void {
    clearTimeout(this.registrationTimer)
    clearInterval(this.heartbeat)
    this.registered = false
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    for (const controller of this.calls.values()) controller.abort()
    this.calls.clear()
  }
  private fail(error: Error): void {
    for (const waiter of this.waiters) waiter.reject(error)
    this.waiters.clear()
    try { this.options.onError?.(error) } catch {}
  }
  private open(): void {
    if (this.disposed) return
    const endpoint = buildBackendUrl(this.client.options.baseUrl, "/api/app-tools/connect")
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:"
    let socket: WebSocket
    try {
      const token = this.client.token
      if (!token) throw new Error("Tool provider requires a token")
      const encoded = btoa(Array.from(new TextEncoder().encode(token), byte => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
      socket = this.client.options.applicationTransport?.provider() ?? new WebSocket(endpoint, ["blade-rpc", `blade-bearer.${encoded}`])
    }
    catch { this.fail(new Error("Tool provider WebSocket unavailable")); this.schedule(); return }
    this.socket = socket
    this.registrationTimer = setTimeout(() => { if (this.socket === socket) { this.fail(new Error("Tool provider registration timed out")); socket.close() } }, 15_000)
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: "register", method: "provider/register", params: { providerId: this.options.providerId, capability: this.options.capability, tools: this.definitions() } }))
    })
    socket.addEventListener("message", event => {
      if (this.socket !== socket || typeof event.data !== "string") return
      void this.receive(socket, event.data).catch(() => { this.fail(new Error("Invalid application tool RPC message")); socket.close() })
    })
    socket.addEventListener("error", () => { if (this.socket === socket) this.fail(new Error("Application tool connection failed")) })
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return
      this.reset()
      this.fail(new Error("Application tool connection closed; unfinished calls will not be replayed"))
      this.schedule()
    })
  }
  private schedule(): void {
    if (this.disposed) return
    this.timer = setTimeout(() => this.open(), Math.min(10_000, 500 * 2 ** Math.min(this.attempts++, 5)))
  }
  private definitions() {
    return this.options.tools.map(({ name, description, inputSchema, outputSchema, annotations }) => ({ name, description, inputSchema, ...(outputSchema ? { outputSchema } : {}), ...(annotations ? { annotations } : {}) }))
  }
  private async receive(socket: WebSocket, text: string): Promise<void> {
    const message = JSON.parse(text) as Wire
    if (message.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC envelope")
    if (message.id === "register" && !message.method) {
      clearTimeout(this.registrationTimer)
      if (message.error || !(message.result as { registered?: boolean })?.registered) {
        this.fail(new Error(message.error?.message ?? "Tool provider registration rejected")); socket.close(); return
      }
      this.registered = true; this.attempts = 0
      if (!this.client.options.applicationTransport) {
        this.heartbeat = setInterval(() => {
          if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ jsonrpc: "2.0", method: "ping" }))
            } catch {
              socket.close()
            }
          }
        }, 20_000)
      }
      for (const waiter of this.waiters) waiter.resolve()
      this.waiters.clear(); return
    }
    if (!this.registered) throw new Error("Provider not registered")
    if (message.method === "pong" && !message.id) return
    if (message.method === "notifications/cancelled") {
      this.calls.get(String(message.params?.requestId))?.abort(); return
    }
    if (!message.id || typeof message.id !== "string" || this.calls.has(message.id)) throw new Error("Invalid RPC request ID")
    const controller = new AbortController()
    this.calls.set(message.id, controller)
    let response: Wire = { jsonrpc: "2.0", id: message.id }
    try {
      if (message.method === "tools/list") {
        response.result = { tools: this.definitions() }
      } else if (message.method === "context/read" && this.options.getContext) {
        const params = message.params
        if (typeof params?.sessionId !== "string" || !params.sessionId || (params.arguments != null && (typeof params.arguments !== "object" || Array.isArray(params.arguments)))) throw new Error("Invalid Context read")
        const attachments = await this.options.getContext((params.arguments ?? {}) as Record<string, unknown>, { sessionId: params.sessionId, signal: controller.signal, previous: params.previous as Record<string, Record<string, unknown>> | undefined, ...Object.fromEntries(["executionId", "requestId", "receivedAt", "timeZone"].flatMap(key => typeof params[key] === "string" && params[key] ? [[key, params[key]]] : [])) })
        response.result = { attachments }
      } else if (message.method === "tools/call") {
        const params = message.params
        const tool = this.options.tools.find(t => t.name === params?.name)
        if (!tool || typeof params?.sessionId !== "string" || !params.sessionId || !params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)) throw new Error("Invalid or unauthorized tool call")
        response.result = await tool.handler(params.arguments as Record<string, unknown>, { sessionId: params.sessionId, signal: controller.signal, ...Object.fromEntries(["executionId", "requestId", "toolCallId", "innerCallId"].flatMap(key => typeof params[key] === "string" && params[key] ? [[key, params[key]]] : [])) })
      } else {
        response.error = { code: -32601, message: "Method not found" }
      }
    } catch (error) {
      let detail = error instanceof Error ? error.message : ""
      for (const secret of [this.options.capability, this.client.token]) {
        if (secret) detail = detail.replaceAll(secret, "[redacted]")
      }
      detail = detail
        .replace(/\bBearer\s+[^\s,;]+|\bsk-[\w-]+|([?&](?:token|key|secret|password|api[_-]?key)=)[^&#\s]+/gi, "$1[redacted]")
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 500)
      response = { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: detail || "Application tool execution failed" } }
    } finally { this.calls.delete(message.id) }
    if (this.socket === socket && socket.readyState === WebSocket.OPEN && !controller.signal.aborted) socket.send(JSON.stringify(response))
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.timer); this.reset()
    this.fail(new Error("Tool provider disposed")); this.onDispose()
  }
}
