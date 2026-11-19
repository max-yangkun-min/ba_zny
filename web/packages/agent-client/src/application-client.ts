import { BladeClient, type BladeClientOptions } from "./blade-client"
import { buildBackendUrl } from "./rest"
import type { TypedSocket } from "./socket"

interface WireValue {
  value: unknown
  attachments: string[]
}
interface Frame {
  id?: string
  method?: string
  user?: string
  params?: unknown
  result?: unknown
  error?: { code: string; message: string }
  event?: string
  args?: WireValue
  ack_id?: string
  handle?: string
  message?: unknown
}
type Listener = (...args: unknown[]) => void

class Events {
  private listeners = new Map<string, Set<Listener>>()
  on(name: string, listener: Listener) {
    let set = this.listeners.get(name)
    if (!set) {
      set = new Set()
      this.listeners.set(name, set)
    }
    set.add(listener)
    return this
  }
  off(name: string, listener?: Listener) {
    if (listener) this.listeners.get(name)?.delete(listener)
    else this.listeners.delete(name)
    return this
  }
  once(name: string, listener: Listener) {
    const wrapped = (...args: unknown[]) => {
      this.off(name, wrapped)
      listener(...args)
    }
    return this.on(name, wrapped)
  }
  fire(name: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(name) ?? [])]) {
      try {
        listener(...args)
      } catch (error) {
        console.warn(
          `[agent-client] "${name}" application handler failed:`,
          error,
        )
      }
    }
  }
  removeAllListeners() {
    this.listeners.clear()
    return this
  }
}

function encode(input: unknown): WireValue {
  const attachments: string[] = []
  const walk = (value: unknown): unknown => {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const bytes =
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      let text = ""
      for (let offset = 0; offset < bytes.length; offset += 8192)
        text += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
      attachments.push(btoa(text))
      return ["bytes", attachments.length - 1]
    }
    if (Array.isArray(value)) return ["list", value.map(walk)]
    if (value && typeof value === "object")
      return [
        "dict",
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, walk(item)]),
      ]
    return ["value", value ?? null]
  }
  return { value: walk(input), attachments }
}
function decode(wire: WireValue): unknown[] {
  const walk = (node: unknown): unknown => {
    if (!Array.isArray(node) || node.length !== 2)
      throw new Error("Invalid application value")
    if (node[0] === "value") return node[1]
    if (node[0] === "bytes")
      return Uint8Array.from(atob(wire.attachments[node[1]]), (c) =>
        c.charCodeAt(0),
      )
    if (node[0] === "list") return node[1].map(walk)
    if (node[0] === "dict")
      return Object.fromEntries(
        node[1].map(([key, value]: [string, unknown]) => [key, walk(value)]),
      )
    throw new Error("Invalid application value")
  }
  const value = walk(wire.value)
  if (!Array.isArray(value)) throw new Error("Invalid application event")
  return value
}

/** Transport selected by BladeApplicationClient; ordinary clients use Socket.IO. */
export interface ApplicationUserTransport {
  socket(): TypedSocket
  provider(): WebSocket
  invalidate(): void
}

/** Backend application: all users share two lazy WebSockets; REST keeps user credentials. */
export class BladeApplicationClient {
  private readonly channels: ApplicationChannel[]
  private readonly clients = new Map<string, BladeClient>()
  private readonly applicationId = crypto.randomUUID()
  constructor(
    private readonly options: Pick<BladeClientOptions, "baseUrl" | "fetchImpl">,
  ) {
    this.channels = [
      new ApplicationChannel(this.options.baseUrl, this.applicationId),
      new ApplicationChannel(this.options.baseUrl, this.applicationId),
    ]
  }
  forUser(
    userId: string,
    options: Omit<
      BladeClientOptions,
      "baseUrl" | "applicationTransport" | "anonymousSessionId"
    >,
  ): BladeClient {
    const saved = this.clients.get(userId)
    if (saved) return saved
    let hash = 0
    for (const character of userId)
      hash = (hash * 31 + character.charCodeAt(0)) | 0
    const channel = this.channels[(hash >>> 0) % this.channels.length]!
    const user = new ApplicationUser(channel, userId, (): BladeClient => client)
    const client: BladeClient = new BladeClient({
      ...this.options,
      ...options,
      tokenStorage: options.tokenStorage ?? "memory",
      applicationTransport: user,
    })
    this.clients.set(userId, client)
    return client
  }
  get connectionCount(): number {
    return this.channels.filter((channel) => channel.isConnected).length
  }
  dispose(): void {
    for (const client of this.clients.values()) {
      client.hub.disposeAll()
      client.logoutToken()
    }
    for (const channel of this.channels) channel.dispose()
    this.clients.clear()
  }
}

class ApplicationChannel {
  private socket?: WebSocket
  private opening?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private heartbeat?: ReturnType<typeof setInterval>
  private stopped = false
  private attempts = 0
  private controlCount = 0
  private readonly controlWaiters: (() => void)[] = []
  private async controlSlot(): Promise<() => void> {
    if (this.controlCount >= 16)
      await new Promise<void>((resolve) => this.controlWaiters.push(resolve))
    else this.controlCount++
    return () => {
      const next = this.controlWaiters.shift()
      if (next) next()
      else this.controlCount--
    }
  }
  private readonly pending = new Map<
    string,
    {
      user: string
      resolve: (result: unknown) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  readonly users = new Map<string, ApplicationUser>()
  constructor(
    private readonly baseUrl: string,
    private readonly applicationId: string,
  ) {}
  get isConnected() {
    return this.socket?.readyState === WebSocket.OPEN
  }
  ensure(): Promise<void> {
    if (this.stopped)
      return Promise.reject(new Error("Application client disposed"))
    if (this.isConnected) return Promise.resolve()
    if (!this.opening) {
      const work = this.open()
      this.opening = work
      void work
        .finally(() => {
          if (this.opening === work) this.opening = undefined
        })
        .catch(() => {})
    }
    return this.opening
  }
  private async open(): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    const candidates = [...this.users.values()].filter(
      (user) => user.demanded && user.client().token,
    )
    const user = candidates[this.attempts % candidates.length]
    let ticket: { token: string }
    try {
      if (!user)
        throw new Error(
          "Application channel requires a demanded user credential",
        )
      // One credential per channel attempt; backoff also rotates past expired credentials.
      ticket = await user
        .client()
        .jsonFromInit<{ token: string }>("/api/app-channels", {
          method: "POST",
          body: JSON.stringify({ application_id: this.applicationId }),
          signal: AbortSignal.timeout(10000),
        })
    } catch (error) {
      this.schedule()
      throw error
    }
    if (this.stopped) throw new Error("Application client disposed")
    const endpoint = buildBackendUrl(this.baseUrl, "/api/app-channels/connect")
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:"
    const socket = new WebSocket(endpoint, [
      "blade-application",
      `blade-channel.${ticket.token}`,
    ])
    this.socket = socket
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Application connection timed out"))
        socket.close()
      }, 15000)
      socket.addEventListener("open", () => {
        if (this.socket !== socket || this.stopped) return
        clearTimeout(timeout)
        this.attempts = 0
        this.heartbeat = setInterval(() => {
          if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ method: "ping" }))
            } catch {
              socket.close()
            }
          }
        }, 20_000)
        resolve()
        for (const user of this.users.values()) user.restore()
      })
      socket.addEventListener("message", (event) => {
        if (this.socket !== socket || typeof event.data !== "string") return
        try {
          this.receive(JSON.parse(event.data) as Frame)
        } catch {
          socket.close()
        }
      })
      socket.addEventListener("error", () => {
        clearTimeout(timeout)
        reject(new Error("Application connection failed"))
      })
      socket.addEventListener("close", () => {
        clearTimeout(timeout)
        reject(new Error("Application connection closed"))
        if (this.socket !== socket) return
        clearInterval(this.heartbeat)
        this.socket = undefined
        for (const request of this.pending.values()) {
          clearTimeout(request.timer)
          request.reject(new Error("Application connection closed"))
        }
        this.pending.clear()
        for (const user of this.users.values()) user.lost()
        this.schedule()
      })
    })
  }
  private schedule() {
    if (
      this.stopped ||
      this.timer ||
      ![...this.users.values()].some((user) => user.demanded)
    )
      return
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        void this.ensure().catch(() => this.schedule())
      },
      Math.min(10000, 500 * 2 ** Math.min(this.attempts++, 5)),
    )
  }
  private receive(frame: Frame) {
    if (frame.method === "pong") return
    if (frame.id) {
      const request = this.pending.get(frame.id)
      if (!request || request.user !== frame.user) return
      this.pending.delete(frame.id)
      clearTimeout(request.timer)
      if (frame.error)
        request.reject(
          Object.assign(new Error(frame.error.message), {
            code: frame.error.code,
            data: {
              code: frame.error.code,
              status: frame.error.code === "auth_busy" ? 429 : 401,
              retry_after: 1,
            },
          }),
        )
      else request.resolve(frame.result)
      return
    }
    const user = frame.user && this.users.get(frame.user)
    if (user) user.receive(frame)
  }
  async request(
    user: string,
    method: string,
    params: unknown,
    timeoutMs = 30000,
  ): Promise<unknown> {
    const release =
      method === "socket/event" ? () => {} : await this.controlSlot()
    try {
      return await new Promise((resolve, reject) => {
        const id = crypto.randomUUID()
        const timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error("Application request timed out"))
        }, timeoutMs)
        this.pending.set(id, { user, resolve, reject, timer })
        try {
          this.send({ id, user, method, params })
        } catch (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(error)
        }
      })
    } finally {
      release()
    }
  }
  send(frame: Frame): void {
    if (!this.isConnected || !this.socket)
      throw new Error("Application connection unavailable")
    this.socket.send(JSON.stringify(frame))
  }
  dispose() {
    this.stopped = true
    clearInterval(this.heartbeat)
    clearTimeout(this.timer)
    this.timer = undefined
    for (const user of this.users.values()) user.lost()
    this.socket?.close()
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(new Error("Application client disposed"))
    }
    this.pending.clear()
    this.users.clear()
  }
}

class ApplicationUser implements ApplicationUserTransport {
  readonly key = crypto.randomUUID()
  readonly events: ApplicationSocket
  readonly providers = new Map<string, ApplicationProviderSocket>()
  private binding?: Promise<void>
  private bindingToken?: string
  constructor(
    readonly channel: ApplicationChannel,
    private readonly userId: string,
    readonly client: () => BladeClient,
  ) {
    this.events = new ApplicationSocket(this)
    channel.users.set(this.key, this)
  }
  get demanded() {
    return this.events.active || this.providers.size > 0
  }
  async bind(): Promise<void> {
    await this.channel.ensure()
    if (!this.demanded) throw new Error("Application user no longer needed")
    const token = this.client().token
    if (!token) throw new Error("Application user requires a token")
    if (!this.binding || this.bindingToken !== token) {
      this.bindingToken = token
      const work = this.channel
        .request(this.key, "user/bind", { user_id: this.userId, token })
        .then((result) => {
          if ((result as { user_id: string }).user_id !== this.userId)
            throw new Error("Application user identity mismatch")
          if (!this.demanded) {
            this.binding = undefined
            this.bindingToken = undefined
            void this.channel
              .request(this.key, "user/unbind", {})
              .catch(() => {})
            throw new Error("Application user no longer needed")
          }
        })
      this.binding = work
      void work.catch(() => {
        if (this.binding === work) this.binding = undefined
      })
    }
    return this.binding
  }
  socket(): TypedSocket {
    return this.events as unknown as TypedSocket
  }
  provider(): WebSocket {
    const provider = new ApplicationProviderSocket(this)
    this.providers.set(provider.handle, provider)
    provider.open()
    return provider as unknown as WebSocket
  }
  invalidate() {
    this.binding = undefined
    this.bindingToken = undefined
    if (!this.client().token && this.channel.isConnected)
      void this.channel.request(this.key, "user/unbind", {}).catch(() => {})
  }
  restore() {
    if (this.events.active) this.events.connect()
  }
  lost() {
    this.invalidate()
    this.events.lost()
    for (const provider of [...this.providers.values()]) provider.closeLocal()
  }
  receive(frame: Frame) {
    if (frame.method === "socket/closed") {
      this.events.lost()
      if (this.events.active) this.events.connect()
      return
    }
    if (frame.method === "tool/closed") {
      this.providers.get(frame.handle ?? "")?.closeLocal()
      return
    }
    if (frame.method === "tool/message") {
      this.providers.get(frame.handle ?? "")?.message(frame.message)
      return
    }
    if (frame.event && frame.args) {
      const args = decode(frame.args)
      if (frame.ack_id)
        args.push((...values: unknown[]) =>
          this.channel.send({
            method: "event/ack",
            user: this.key,
            ack_id: frame.ack_id,
            params: encode(values),
          }),
        )
      this.events.fire(frame.event, ...args)
    }
  }
}

class ApplicationSocket extends Events {
  connected = false
  active = false
  readonly io = new Events()
  private connecting?: Promise<void>
  private generation = 0
  constructor(private readonly user: ApplicationUser) {
    super()
  }
  connect(): this {
    this.active = true
    if (this.connected || this.connecting) return this
    const generation = ++this.generation
    const work = this.user
      .bind()
      .then(() => {
        if (generation !== this.generation || !this.active) return
        return this.user.channel.request(this.user.key, "socket/connect", {})
      })
      .then(() => {
        if (generation !== this.generation || !this.active) return
        this.connected = true
        this.fire("connect")
      })
      .catch((error) => {
        if (generation === this.generation && this.active) {
          // Logical auth failures use SessionHub's existing retry; physical startup keeps demand.
          if (error?.code === "auth_busy" || error?.code === "unauthorized")
            this.active = false
          this.fire("connect_error", error)
        }
      })
      .finally(() => {
        if (this.connecting === work) this.connecting = undefined
      })
    this.connecting = work
    return this
  }
  disconnect(): this {
    this.active = false
    this.lost()
    if (this.user.channel.isConnected)
      void this.user.channel
        .request(this.user.key, "socket/disconnect", {})
        .catch(() => {})
    return this
  }
  lost() {
    const wasConnected = this.connected
    this.connected = false
    this.connecting = undefined
    this.generation++
    if (wasConnected) this.fire("disconnect", "transport close")
  }
  emit(event: string, ...args: unknown[]): this {
    this.send(event, args)
    return this
  }
  timeout(timeoutMs: number) {
    return {
      emit: (event: string, ...args: unknown[]) => {
        this.send(event, args, timeoutMs)
        return this
      },
    }
  }
  private send(event: string, values: unknown[], timeoutMs?: number) {
    const args = [...values]
    const callback =
      typeof args.at(-1) === "function" ? (args.pop() as Listener) : undefined
    const generation = this.generation
    const deadline = Date.now() + (timeoutMs ?? 30000)
    const work = (async () => {
      if (!this.active) throw new Error("Application user disconnected")
      if (!this.connected) await this.connecting
      if (!this.connected || this.generation !== generation)
        throw new Error("Application user disconnected")
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("Application request timed out")
      const params = { event, args: encode(args) }
      if (!callback) {
        this.user.channel.send({
          user: this.user.key,
          method: "socket/event",
          params,
        })
        return
      }
      return this.user.channel.request(
        this.user.key,
        "socket/event",
        params,
        remaining,
      )
    })()
    void work.then(
      (result) => {
        if (!callback) return
        const values = decode(result as WireValue)
        if (timeoutMs !== undefined) callback?.(null, ...values)
        else callback?.(...values)
      },
      (error) => {
        if (timeoutMs !== undefined) callback?.(error)
        else if (callback) callback(error)
      },
    )
  }
}

class ApplicationProviderSocket extends Events {
  readonly handle = crypto.randomUUID()
  readyState: number = WebSocket.CONNECTING
  constructor(private readonly user: ApplicationUser) {
    super()
  }
  addEventListener(name: string, listener: Listener) {
    this.on(name, listener)
  }
  open() {
    void this.user.bind().then(
      () => {
        if (this.readyState !== WebSocket.CONNECTING) return
        this.readyState = WebSocket.OPEN
        this.fire("open", new Event("open"))
      },
      () => {
        if (this.readyState !== WebSocket.CLOSED) {
          this.fire("error", new Event("error"))
          this.closeLocal()
        }
      },
    )
  }
  send(text: string) {
    if (this.readyState !== WebSocket.OPEN)
      throw new Error("Application provider closed")
    const message = JSON.parse(text) as {
      id?: string
      method?: string
      params?: Record<string, unknown>
    }
    if (message.method === "provider/register") {
      void this.user.channel
        .request(this.user.key, "tool/register", {
          ...message.params,
          handle: this.handle,
        })
        .then(
          (result) => this.message({ jsonrpc: "2.0", id: message.id, result }),
          (error) =>
            this.message({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32001, message: error.message },
            }),
        )
    } else
      this.user.channel.send({
        method: "tool/result",
        user: this.user.key,
        handle: this.handle,
        message,
      })
  }
  message(message: unknown) {
    if (this.readyState === WebSocket.OPEN)
      this.fire(
        "message",
        new MessageEvent("message", { data: JSON.stringify(message) }),
      )
  }
  close() {
    if (this.readyState === WebSocket.CLOSED) return
    if (this.user.channel.isConnected)
      void this.user.channel
        .request(this.user.key, "tool/unregister", { handle: this.handle })
        .catch(() => {})
    this.closeLocal()
  }
  closeLocal() {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.user.providers.delete(this.handle)
    this.fire("close", new Event("close"))
    this.removeAllListeners()
  }
}
