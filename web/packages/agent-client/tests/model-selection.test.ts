import { expect, it, vi } from "vitest"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"

function fixture(reply: Record<string, unknown>) {
  const emitWithAck = vi.fn(async (event: string) => event === "chat:model" ? reply : { ok: true, is_running: false })
  const runtime = {
    ensureConnected() {}, emitEvent() {}, emitWithAck,
    fetchTurnsPage: async () => ({ turns: [], nextBefore: null, currentMode: "executing" }),
    fetchTurnIndex: async () => ({ sessionId: "s1", items: [] }),
    fetchCommands: async () => [], fetchSessionInfo: async () => ({ status: "created" }), onDispose: () => true,
  } as unknown as SessionRuntime
  return { session: new AgentSession("s1", runtime, "connected"), emitWithAck }
}

it("selects a session model immediately without sending another user message", async () => {
  const { session, emitWithAck } = fixture({ status: "ok", model: "new-model" })
  await session._bootstrap()
  expect(await session.selectModel("new-model")).toBe(true)
  expect(emitWithAck).toHaveBeenCalledWith("chat:model", { session_id: "s1", model: "new-model" }, 30_000)
  expect(emitWithAck.mock.calls.some(([event]) => event === "chat:append")).toBe(false)
  expect(session.getState().turns).toHaveLength(0)
})

it("surfaces an invalid model response without claiming success", async () => {
  const { session } = fixture({ status: "error", message: "该模型暂不可用" })
  const error = vi.fn()
  session.on("error", error)
  await session._bootstrap()
  expect(await session.selectModel("invalid-model")).toBe(false)
  expect(error).toHaveBeenCalledWith({ message: "该模型暂不可用" })
})
