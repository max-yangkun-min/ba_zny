import { AgentSession, type BladeClient, type TurnProjection } from "@blade-hq/agent-client/internal"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { BladeProvider } from "../src/context"
import { useAgentSession } from "../src/hooks/use-agent-session"

function wrapper(client: BladeClient) {
  return ({ children }: { children: ReactNode }) => (
    <BladeProvider client={client}>{children}</BladeProvider>
  )
}

describe("useAgentSession", () => {
  it("自动建会话后，宿主回填同一 sessionId 不重连、不丢会话实例", async () => {
    const created = AgentSession.fromTurns("auto-1", [])
    const connectSpy = vi.fn(async (id: string) =>
      id === "auto-1" ? created : AgentSession.fromTurns(id, []),
    )
    const client = {
      hasToken: () => true,
      sessions: { create: async () => AgentSession.fromTurns("auto-1", []) },
      hub: { connect: connectSpy },
    } as unknown as BladeClient

    // 初始无 sessionId：自动建会话
    const { result, rerender } = renderHook(
      ({ sid }: { sid?: string }) => useAgentSession(sid),
      { wrapper: wrapper(client), initialProps: {} as { sid?: string } },
    )

    await waitFor(() => expect(result.current.session).not.toBeNull())
    const firstSession = result.current.session
    expect(firstSession?.sessionId).toBe("auto-1")

    // 宿主把自动创建的 id 回填为受控 prop（Vue 写回 session-id 的等价场景）
    await act(async () => {
      rerender({ sid: "auto-1" })
    })

    // 关键：仍是同一实例，没有因 prop 变化而拆掉重连
    expect(result.current.session).toBe(firstSession)
  })

  it("sessionId 切到不同的 id 时才重连", async () => {
    const client = {
      hasToken: () => true,
      sessions: { create: async () => AgentSession.fromTurns("auto-x", []) },
      hub: {
        connect: async (
          id: string,
          options?: { setup?: (session: AgentSession) => void },
        ) => {
          const session = AgentSession.fromTurns(id, [])
          options?.setup?.(session)
          return session
        },
      },
    } as unknown as BladeClient

    const { result, rerender } = renderHook(
      ({ sid }: { sid?: string }) => useAgentSession(sid),
      { wrapper: wrapper(client), initialProps: { sid: "session-a" } },
    )
    await waitFor(() => expect(result.current.session?.sessionId).toBe("session-a"))

    await act(async () => {
      rerender({ sid: "session-b" })
    })
    await waitFor(() => expect(result.current.session?.sessionId).toBe("session-b"))
  })

  it("发布 session 前先完成事件订阅，连接窗口内的结果不会丢失", async () => {
    const session = AgentSession.fromTurns("running-session", [])
    const received: string[] = []
    const liveTurn: TurnProjection = {
      id: "live-turn",
      sequence: 1,
      turn_id: "live-turn",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "live-tool",
          tool_name: "update_plan",
          display_name: "更新任务进度",
          arguments: '{"plan":[]}',
          result: "Plan updated",
          status: "done",
        },
      ],
      model: null,
      usage: null,
      duration_ms: 0,
    }
    const client = {
      hasToken: () => true,
      sessions: { create: async () => AgentSession.fromTurns("unused", []) },
      hub: {
        connect: async (
          _id: string,
          options?: { setup?: (session: AgentSession) => void },
        ) => {
          options?.setup?.(session)
          session._handleTurnEnd(liveTurn)
          return session
        },
      },
    } as unknown as BladeClient

    const { result } = renderHook(
      () =>
        useAgentSession("running-session", {
          onSessionConnected: (connected) => {
            const off = connected.on("toolResult", ({ toolCall }) => {
              received.push(toolCall.id)
            })
            return off
          },
        }),
      { wrapper: wrapper(client) },
    )

    await waitFor(() => expect(result.current.session).toBe(session))
    expect(received).toEqual(["live-tool"])
    expect(result.current.state?.messages.at(-1)?.tool_calls?.[0]?.id).toBe("live-tool")
  })
})
