import { AgentSession, type BladeClient } from "@blade-hq/agent-client"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { BladeProvider } from "../src/context"
import { useReplay } from "../src/hooks/use-replay"

function wrapper(client: BladeClient) {
  return ({ children }: { children: ReactNode }) => (
    <BladeProvider client={client}>{children}</BladeProvider>
  )
}

function makeClient(getReplayPreview: () => Promise<unknown>): BladeClient {
  return {
    hasToken: () => true,
    sessions: { getReplayPreview },
  } as unknown as BladeClient
}

describe("useReplay", () => {
  it("preview 还没回来时不放行——慢网络下一打开就点会绕过这道检查", async () => {
    let resolvePreview!: (value: unknown) => void
    const client = makeClient(
      () =>
        new Promise((resolve) => {
          resolvePreview = resolve
        }),
    )
    const session = AgentSession.fromTurns("s1", [])

    const { result } = renderHook(() => useReplay(session), { wrapper: wrapper(client) })

    expect(result.current.canReplay).toBe(false)

    await act(async () => {
      resolvePreview({ session_id: "s1", supported: true, reason: null })
    })
    await waitFor(() => expect(result.current.canReplay).toBe(true))
  })

  it("preview 说不支持时给出原因且不放行", async () => {
    const client = makeClient(async () => ({
      session_id: "s1",
      supported: false,
      reason: "只能回放自己的对话",
    }))
    const session = AgentSession.fromTurns("s1", [])

    const { result } = renderHook(() => useReplay(session), { wrapper: wrapper(client) })

    await waitFor(() => expect(result.current.unsupportedReason).toBe("只能回放自己的对话"))
    expect(result.current.canReplay).toBe(false)
  })

  it("源会话跑完后重新问一次能不能回放，不用刷新页面", async () => {
    const session = AgentSession.fromTurns("s1", [])
    let sourceRunning = true
    const getReplayPreview = vi.fn(async () =>
      sourceRunning
        ? { session_id: "s1", supported: false, reason: "对话还在进行中，等这一轮结束再回放" }
        : { session_id: "s1", supported: true, reason: null },
    )
    const client = makeClient(getReplayPreview as unknown as () => Promise<unknown>)

    act(() => {
      session._handleTurnStart({
        turn_id: "t1",
        sequence: 1,
        status: "streaming",
        blocks: [],
        tool_calls: [],
        // biome-ignore lint/suspicious/noExplicitAny: 测试只需要驱动流式状态
      } as any)
    })

    const { result } = renderHook(() => useReplay(session), { wrapper: wrapper(client) })
    await waitFor(() => expect(result.current.canReplay).toBe(false))
    await waitFor(() => expect(result.current.unsupportedReason).toContain("还在进行中"))

    sourceRunning = false
    act(() => {
      session._handleChatEnd({ status: "completed" })
    })
    await waitFor(() => expect(result.current.canReplay).toBe(true))
    expect(result.current.unsupportedReason).toBeNull()
  })

  it("冲突未决时点退出：按 continue_replay 收尾，不留下卡死的对话", async () => {
    const client = makeClient(async () => ({ session_id: "s1", supported: true, reason: null }))
    const frames: Record<string, unknown>[] = []
    const session = new AgentSession("s1", {
      ensureConnected() {},
      async emitWithAck(_event: string, payload: Record<string, unknown>) {
        frames.push(payload)
        return frames.length === 1 ? {status:"decision_required",replay_mismatch:{actual_message:"新问题",expected_message:"原问题"}} : {status:"ok",delivery:{status:"accepted",item_id:"one"}}
      },
    } as unknown as ConstructorParameters<typeof AgentSession>[1], "connected")
    const exitReplay = vi.fn(async () => undefined)
    session.exitReplay = exitReplay
    const { result } = renderHook(() => useReplay(session), { wrapper: wrapper(client) })
    let sending!: ReturnType<AgentSession["send"]>
    act(() => { sending = session.send("新问题",{requestId:"original"}) })
    await waitFor(() => expect(result.current.mismatch).not.toBeNull())
    const pending = result.current.mismatch
    if (!pending) throw new Error("mismatch 应该已经出现")

    await act(async () => {
      await result.current.exitToAutonomous()
    })

    expect(await sending).toMatchObject({status:"accepted"})
    expect(frames[1]).toMatchObject({client_request_id:"original",replay_resolution:"continue_replay"})
    expect(exitReplay).not.toHaveBeenCalled()
  })
})
