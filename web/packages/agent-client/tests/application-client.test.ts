import { afterEach, expect, it, vi } from "vitest"
import { BladeApplicationClient } from "../src/application-client"

interface Frame {
  id?: string
  user?: string
  method?: string
  params?: Record<string, unknown>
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
