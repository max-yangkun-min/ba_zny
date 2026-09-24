import { type BladeClient, SessionHub } from "@blade-hq/agent-client/internal"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAuthStore } from "../stores/auth-store"
import { useConnectionStore } from "../stores/connection-store"
import { AppEventRouter } from "./event-bridge"
import { holdSocketConnection, releaseSocketConnection } from "./startup-connection-gate"

function fakeClient(hasToken = true) {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket = {
    active: false,
    connected: false,
    id: "socket-1",
    io: { on: vi.fn() },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    }),
    off: vi.fn(),
    emit: vi.fn(),
    connect: vi.fn(() => {
      socket.connected = true
      for (const handler of handlers.get("connect") ?? []) handler()
    }),
    disconnect: vi.fn(() => {
      socket.connected = false
    }),
    removeAllListeners: vi.fn(),
  }
  const client = {
    options: { token: () => (hasToken ? "persisted-token" : null) },
    socket: () => socket,
  } as unknown as BladeClient & { hub: SessionHub }
  ;(client as { hub: SessionHub }).hub = new SessionHub(client)
  return { socket, client }
}

let routers: AppEventRouter[] = []

function build(client: BladeClient) {
  const created = new AppEventRouter(client)
  routers.push(created)
  return created
}

beforeEach(() => {
  // 门控是模块级单例：每个用例从「未扣住」开始
  releaseSocketConnection()
  routers = []
  useAuthStore.setState({ token: null, socketAuthToken: null, user: null })
})

afterEach(() => {
  for (const router of routers) router.destroy()
})

describe("启动连接门控", () => {
  it("扣住期间构造器和认证完成都不建连接，放行后只连一次", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient()

    const router = build(client)
    // 旧 token 还在 localStorage 里，但身份还没确认
    expect(socket.connect).not.toHaveBeenCalled()
    expect(useConnectionStore.getState().status).toBe("disconnected")

    // hydrateFromCookie 拿到身份后会走这里
    router.reconnect()
    expect(socket.connect).not.toHaveBeenCalled()

    releaseSocketConnection()
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it("门控打开后没有身份就不连接", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient(false)

    const router = build(client)
    router.reconnect()

    releaseSocketConnection()
    expect(socket.connect).not.toHaveBeenCalled()
  })

  it("不扣住时保持原有连接时序（扩展等宿主）", () => {
    const { client, socket } = fakeClient()

    build(client)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it("门控打开后的断线重连不受影响", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient()
    const router = build(client)

    releaseSocketConnection()
    expect(socket.connect).toHaveBeenCalledTimes(1)

    router.reconnect()
    expect(socket.connect).toHaveBeenCalledTimes(2)
  })

  it("销毁后不再响应门控，避免旧实例重复连接", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient()
    const router = build(client)
    router.reconnect()
    router.destroy()

    releaseSocketConnection()
    expect(socket.connect).not.toHaveBeenCalled()
  })
})
