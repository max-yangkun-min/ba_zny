import type { BladeClient } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { useChatStore } from "../stores/chat-store"
import { AgentSocket } from "./event-bridge"

function askTurn(status: "cancelled" | "awaiting_answer"): TurnProjection {
  return {
    id: "turn-1",
    sequence: 1,
    turn_id: "turn-1",
    loop_id: "root",
    role: "assistant",
    status: "paused",
    blocks: [],
    tool_calls: [
      {
        id: "ask-1",
        tool_name: "AskUserQuestion",
        display_name: "询问用户",
        arguments: '{"questions":[{"question":"继续吗？","options":[]}]}',
        result: '{"questions":[{"question":"继续吗？","options":[]}]}',
        status,
      },
    ],
  }
}

function fakeClient(
  fetchTurns: () => Promise<TurnProjection[]>,
  isRunning = false,
): BladeClient {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const socket = {
    active: false,
    connected: true,
    id: "socket-1",
    io: {
      on: vi.fn(),
    },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    }),
    emit: vi.fn(),
    connect: vi.fn(),
    timeout: vi.fn(() => ({
      emit: (
        _event: string,
        _payload: unknown,
        callback: (error: Error | null, response: unknown) => void,
      ) => callback(null, { ok: true, is_running: isRunning }),
    })),
  }
  return {
    options: { token: "test-token" },
    socket: () => socket,
    sessions: {
      getSessionTurns: fetchTurns,
    },
  } as unknown as BladeClient
}

describe("AgentSocket reconnect recovery", () => {
  it("空闲会话重新订阅后也会恢复等待回答的持久化投影", async () => {
    const sessionId = "session-paused"
    const fetchTurns = vi.fn(async () => [askTurn("awaiting_answer")])
    useChatStore.getState().setTurns(sessionId, [askTurn("cancelled")])
    useChatStore.getState().setStreaming(sessionId, false)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns))
    agentSocket.subscribe(sessionId)

    await vi.waitFor(() => {
      expect(fetchTurns).toHaveBeenCalledWith(sessionId)
      expect(
        useChatStore.getState().turns[sessionId]?.[0]?.tool_calls[0]?.status,
      ).toBe("awaiting_answer")
    })
  })
})

describe("AgentSocket running state recovery", () => {
  it("服务端确认空闲后清理残留的流式状态", async () => {
    const sessionId = "session-stale-streaming"
    const fetchTurns = vi.fn(async () => [])
    useChatStore.getState().setStreaming(sessionId, true)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns))
    await expect(agentSocket.refreshRunningState(sessionId)).resolves.toBe(false)

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
    await vi.waitFor(() => expect(fetchTurns).toHaveBeenCalledWith(sessionId))
  })

  it("服务端确认仍在运行时保留流式状态", async () => {
    const sessionId = "session-real-streaming"
    const fetchTurns = vi.fn(async () => [])
    useChatStore.getState().setStreaming(sessionId, false)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns, true))
    await expect(agentSocket.refreshRunningState(sessionId)).resolves.toBe(true)

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(true)
    expect(fetchTurns).not.toHaveBeenCalled()
  })
})
