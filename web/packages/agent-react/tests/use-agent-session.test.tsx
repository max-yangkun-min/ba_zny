import { AgentSession, type BladeClient } from "@blade-hq/agent-client"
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
      hub: { connect: async (id: string) => AgentSession.fromTurns(id, []) },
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
})
