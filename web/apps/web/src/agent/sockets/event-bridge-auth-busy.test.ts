import type { BladeClient } from "@blade-hq/agent-client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentSocket } from "./event-bridge"

describe("AgentSocket auth busy reconnect", () => {
  afterEach(() => vi.useRealTimers())

  it("按 retry_after 重连，destroy 后取消旧 timer", () => {
    vi.useFakeTimers()
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const socket = {
      active: false,
      connected: false,
      id: undefined,
      io: { on: vi.fn() },
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler)
      }),
      emit: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      removeAllListeners: vi.fn(),
    }
    const client = {
      options: { token: "fixture-token" },
      socket: () => socket,
    } as unknown as BladeClient
    const agentSocket = new AgentSocket(client)
    expect(socket.connect).toHaveBeenCalledTimes(1)

    handlers.get("connect_error")?.(Object.assign(new Error("busy"), {
      data: { code: "auth_busy", status: 429, retry_after: 1 },
    }))
    vi.advanceTimersByTime(999)
    expect(socket.connect).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(socket.connect).toHaveBeenCalledTimes(2)

    handlers.get("connect_error")?.(Object.assign(new Error("busy"), {
      data: { code: "auth_busy", status: 429, retry_after: 1 },
    }))
    agentSocket.destroy()
    vi.runAllTimers()
    expect(socket.connect).toHaveBeenCalledTimes(2)
  })
})
