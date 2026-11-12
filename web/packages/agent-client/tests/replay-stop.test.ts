import { expect, it, vi } from "vitest"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"

function fixture() {
  const requests: string[] = []
  let stops = 0
  let finishStop!: (reply: Record<string, unknown>) => void
  const runtime = {
    ensureConnected() {},
    emitEvent() {},
    emitWithAck: vi.fn(async (event: string, payload: Record<string, unknown>) => {
      if (event === "chat:append") {
        requests.push(payload.client_request_id as string)
        return { status: "ok", delivery: { status: "accepted", item_id: `item-${requests.length}`, execution_id: `run-${requests.length}` } }
      }
      if (event === "chat:stop") {
        if (++stops > 1) return { status: "idle" }
        return await new Promise<Record<string, unknown>>((resolve) => { finishStop = resolve })
      }
      return { ok: true, is_running: false }
    }),
    fetchTurnsPage: async () => ({ turns: [], nextBefore: null, currentMode: "executing" }),
    fetchTurnIndex: async () => ({ sessionId: "s1", items: [] }),
    fetchCommands: async () => [],
    fetchSessionInfo: async () => ({ status: "created", replay_state: { status: "replay", speed: 1 } }),
    onDispose: () => true,
  } as unknown as SessionRuntime
  return { session: new AgentSession("s1", runtime, "connected"), requests, finishStop: (reply: Record<string, unknown>) => finishStop(reply) }
}

it("a settled replay stop only clears its matching pending send", async () => {
  const f = fixture()
  await f.session._bootstrap()
  expect(await f.session.send("replay input")).toMatchObject({status:"accepted"})
  f.session._handleChatStart()
  const stop = f.session.stop("run-1")
  f.finishStop({ status: "stopped", cancelled_client_request_ids: [f.requests[0]] })
  await stop
  // The BA stop ACK is not the durable execution terminal.
  expect(f.session.getState().isStreaming).toBe(true)
  f.session._handleChatEnd({status:"interrupted",chat_run_id:"run-1"})
  expect(f.session.getState().isStreaming).toBe(false)
})

it("a delayed replay stop cannot clear the next accepted send", async () => {
  const f = fixture()
  await f.session._bootstrap()
  expect(await f.session.send("first")).toMatchObject({status:"accepted"})
  f.session._handleChatStart()
  const stop = f.session.stop("run-1")
  f.session._handleChatEnd({ status: "interrupted", queued: true, cancelled_client_request_ids: [f.requests[0]] })
  expect(await f.session.send("second")).toMatchObject({status:"accepted"})
  f.finishStop({ status: "stopped", cancelled_client_request_ids: [f.requests[0]] })
  await stop
  expect(f.session.getState().isStreaming).toBe(true)
})

it("an unconfirmed stop keeps the current loading state", async () => {
  const f = fixture()
  await f.session._bootstrap()
  expect(await f.session.send("replay input")).toMatchObject({status:"accepted"})
  f.session._handleChatStart()
  const stop = f.session.stop("run-1")
  f.finishStop({ status: "stopping", cancelled_client_request_ids: [f.requests[0]] })
  await stop
  expect(f.session.getState().isStreaming).toBe(true)
})
