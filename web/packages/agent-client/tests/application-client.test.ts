import { afterEach, expect, it, vi } from "vitest"
import { BladeApplicationClient } from "../src/application-client"
import { makeToolCall, makeTurn } from "./factories"

interface Frame {
  id?: string
  user?: string
  method?: string
  params?: Record<string, unknown>
}

function decodeWireValue(value: unknown): unknown {
  const [kind, content] = value as [string, unknown]
  if (kind === "value") return content
  if (kind === "list") return (content as unknown[]).map(decodeWireValue)
  if (kind === "dict") return Object.fromEntries(
    (content as [string, unknown][]).map(([key, item]) => [key, decodeWireValue(item)]),
  )
  throw new Error(`Unexpected test wire value: ${kind}`)
}

function eventPayload(frame: Frame): Record<string, unknown> {
  const args = frame.params!.args as { value: unknown }
  return (decodeWireValue(args.value) as Record<string, unknown>[])[0]
}

class Socket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  static instances: Socket[] = []
  readyState = Socket.CONNECTING
  bound = false
  sent: Frame[] = []
  constructor() {
    super()
    Socket.instances.push(this)
  }
  open() {
    this.readyState = Socket.OPEN
    this.dispatchEvent(new Event("open"))
  }
  send(text: string) {
    const frame = JSON.parse(text) as Frame
    this.sent.push(frame)
    if (frame.method === "user/bind") return
    if (frame.method === "user/unbind") this.bound = false
    if (frame.id && frame.method === "socket/event") {
      const payload = eventPayload(frame)
      // The server's ChatSend schema allows absent arrays, but rejects null.
      const invalid = frame.params!.event === "chat:append" &&
        ["context_attachments", "refs", "topic_asset_refs"].some(key => key in (payload.options as object) && !Array.isArray((payload.options as Record<string, unknown>)[key]))
      const response = frame.params!.event === "chat:append"
        ? invalid ? { status: "rejected" } : { status: "ok", delivery: { status: "accepted", item_id: "answer-one" } }
        : { ok: true, is_running: false }
      this.receive({ id: frame.id, user: frame.user, result: {
        value: ["list", [["dict", Object.entries(response).map(([key, value]) => [key, ["value", value]])]]],
        attachments: [],
      } })
      return
    }
    if (frame.id)
      this.receive({
        id: frame.id,
        user: frame.user,
        result: { registered: true, sid: "logical" },
      })
  }
  releaseBind() {
    const frame = this.sent.find((frame) => frame.method === "user/bind")!
    this.bound = true
    this.receive({
      id: frame.id,
      user: frame.user,
      result: { user_id: frame.params!.user_id },
    })
  }
  receive(frame: object) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    )
  }
  close() {
    this.readyState = Socket.CLOSED
    this.dispatchEvent(new Event("close"))
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Socket.instances = []
})

function setup() {
  vi.stubGlobal("WebSocket", Socket)
  const application = new BladeApplicationClient({
    baseUrl: "http://ba.internal",
    fetchImpl: async () => new Response(JSON.stringify({ token: "ticket" })),
  })
  const client = application.forUser("alice", { token: "alice-token" })
  return { application, client }
}

async function pendingBind() {
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(1))
  const socket = Socket.instances[0]!
  socket.open()
  await vi.waitFor(() =>
    expect(socket.sent.some((frame) => frame.method === "user/bind")).toBe(
      true,
    ),
  )
  return socket
}

it("sends a single heartbeat per physical socket with multiple logical providers", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  const { application, client } = setup()
  const providers = ["first", "second"].map(providerId => client.connectToolProvider({
    providerId, capability: "source-secret-123456", tools: [],
  }))
  try {
    const socket = await pendingBind()
    socket.releaseBind()
    await Promise.all(providers.map(provider => provider.ready()))
    vi.advanceTimersByTime(20_000)
    expect(socket.sent.filter(frame => frame.method === "ping")).toEqual([{ method: "ping" }])
    expect(socket.sent.filter(frame => frame.method === "tool/result")).toEqual([])
    socket.receive({ method: "pong" })
    expect(application.connectionCount).toBe(1)
  } finally { application.dispose() }
})

it.each(["logout", "provider disposal"])(
  "releases a late bind after %s",
  async (mode) => {
    const { application, client } = setup()
    const provider =
      mode === "provider disposal"
        ? client.connectToolProvider({
            providerId: "provider",
            capability: "source-secret-123456",
            tools: [],
          })
        : undefined
    const ready = provider?.ready().catch(() => {})
    if (!provider) client.socket().connect()
    try {
      const socket = await pendingBind()
      if (provider) provider.dispose()
      else client.logoutToken()
      await vi.waitFor(() =>
        expect(
          socket.sent.some(
            (frame) =>
              frame.method === (provider ? "tool/unregister" : "user/unbind"),
          ),
        ).toBe(true),
      )
      const previous = socket.sent.filter(
        (frame) => frame.method === "user/unbind",
      ).length
      socket.releaseBind()
      await vi.waitFor(() =>
        expect(
          socket.sent.filter((frame) => frame.method === "user/unbind").length,
        ).toBeGreaterThan(previous),
      )
      expect(socket.bound).toBe(false)
      expect(
        socket.sent.some(
          (frame) =>
            frame.method === "socket/connect" ||
            frame.method === "tool/register",
        ),
      ).toBe(false)
      await ready
    } finally {
      provider?.dispose()
      application.dispose()
    }
  },
)

it("keeps a demanded provider without opening a disconnected logical socket", async () => {
  const { application, client } = setup()
  const provider = client.connectToolProvider({
    providerId: "provider",
    capability: "source-secret-123456",
    tools: [],
  })
  client.socket().connect()
  try {
    const socket = await pendingBind()
    client.socket().disconnect()
    await vi.waitFor(() =>
      expect(
        socket.sent.some((frame) => frame.method === "socket/disconnect"),
      ).toBe(true),
    )
    socket.releaseBind()
    await provider.ready()
    expect(socket.bound).toBe(true)
    expect(socket.sent.some((frame) => frame.method === "socket/connect")).toBe(
      false,
    )
    expect(client.socket().connected).toBe(false)
  } finally {
    provider.dispose()
    application.dispose()
  }
})

it("sends a native question answer through the application channel without turning optional arrays into null", async () => {
  const { application, client } = setup()
  const toolCallId = "confirm-mail"
  client.hub.configure({ fetchSessionInfo: async () => ({ status: "waiting_for_input", viewer_role: "owner" }) })
  vi.spyOn(client.sessions, "getSessionTurnsPage").mockResolvedValue({
    turns: [makeTurn({ tool_calls: [makeToolCall({ id: toolCallId, tool_name: "AskUserQuestion", status: "awaiting_answer" })] })],
    nextBefore: null,
    currentMode: "executing",
  })
  try {
    const connecting = client.hub.connect("question-session")
    const socket = await pendingBind()
    socket.releaseBind()
    const session = await connecting
    const answer = { tool_call_id: toolCallId, selections: { 0: [1] }, custom: {} }
    await expect(session.send("取消发送", { askUserAnswer: answer })).resolves.toMatchObject({ status: "accepted" })
    const frame = socket.sent.find(frame => frame.method === "socket/event" && frame.params!.event === "chat:append")!
    const payload = eventPayload(frame)
    expect((payload.options as Record<string, unknown>).askuser_answer).toEqual(answer)
    expect(payload.message).toBe("取消发送")
    expect(payload).not.toHaveProperty("context_attachments")
    expect(payload).not.toHaveProperty("refs")
    expect(payload).not.toHaveProperty("topic_asset_refs")
    expect(session.getState().askAnswers[toolCallId]).toBeUndefined()
  } finally { application.dispose() }
})

it("omits undefined object fields while preserving explicit null and array positions", async () => {
  const { application, client } = setup()
  client.socket().connect()
  try {
    const socket = await pendingBind()
    socket.releaseBind()
    await vi.waitFor(() => expect(client.socket().connected).toBe(true))
    await client.requestCommand("fixture:request", {
      absent: undefined,
      explicit: null,
      nested: { absent: undefined, retained: "value" },
      values: [undefined, null, "last"],
    }, 1000)
    const frame = socket.sent.find(frame => frame.method === "socket/event" && frame.params!.event === "fixture:request")!
    expect(eventPayload(frame)).toEqual({ explicit: null, nested: { retained: "value" }, values: [null, null, "last"] })
  } finally { application.dispose() }
})
