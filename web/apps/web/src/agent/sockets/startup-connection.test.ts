import type { BladeClient } from "@blade-hq/agent-client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useAuthStore } from "../stores/auth-store"
import { useConnectionStore } from "../stores/connection-store"
import { AgentSocket } from "./event-bridge"
import { holdSocketConnection, releaseSocketConnection } from "./startup-connection-gate"

function fakeClient(hasToken = true) {
  const socket = {
    active: false,
    connected: false,
    id: "socket-1",
    io: { on: vi.fn() },
    on: vi.fn(),
    emit: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    removeAllListeners: vi.fn(),
  }
  return {
    socket,
    client: {
      options: { token: () => (hasToken ? "persisted-token" : null) },
      socket: () => socket,
    } as unknown as BladeClient,
  }
}

let sockets: AgentSocket[] = []

function build(client: BladeClient) {
  const created = new AgentSocket(client)
  sockets.push(created)
  return created
}

beforeEach(() => {
  // 门控是模块级单例：每个用例从「未扣住」开始
  releaseSocketConnection()
  sockets = []
  useAuthStore.setState({ token: null, socketAuthToken: null, user: null })
})

afterEach(() => {
  for (const socket of sockets) socket.destroy()
})

describe("启动连接门控", () => {
  it("扣住期间构造器和认证完成都不建连接，放行后只连一次", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient()

    const agentSocket = build(client)
    // 旧 token 还在 localStorage 里，但身份还没确认
    expect(socket.connect).not.toHaveBeenCalled()
    expect(useConnectionStore.getState().status).toBe("disconnected")

    // hydrateFromCookie 拿到身份后会走这里
    agentSocket.reconnect()
    expect(socket.connect).not.toHaveBeenCalled()

    releaseSocketConnection()
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it("门控打开后没有身份就不连接", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient(false)

    const agentSocket = build(client)
    agentSocket.reconnect()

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
    const agentSocket = build(client)

    releaseSocketConnection()
    expect(socket.connect).toHaveBeenCalledTimes(1)

    agentSocket.reconnect()
    expect(socket.connect).toHaveBeenCalledTimes(2)
  })

  it("销毁后不再响应门控，避免旧实例重复连接", () => {
    holdSocketConnection()
    const { client, socket } = fakeClient()
    const agentSocket = build(client)
    agentSocket.reconnect()
    agentSocket.destroy()

    releaseSocketConnection()
    expect(socket.connect).not.toHaveBeenCalled()
  })
})
