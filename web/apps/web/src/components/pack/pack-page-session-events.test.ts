import type { BladeClient } from "@blade-hq/agent-client"
import type { SessionHubEvents } from "@blade-hq/agent-client/internal"
import { expect, it, vi } from "vitest"
import { packPageSessionEvents } from "./pack-page-session-events"

it("forwards one live terminal event per run and maps interrupted to stopped", () => {
  let receive!: (event: SessionHubEvents["runEnded"]) => void
  const off = vi.fn()
  const unwatch = vi.fn()
  const hub = {
    watchStatus: vi.fn(() => unwatch),
    on: vi.fn((event: string, listener: typeof receive) => {
      if (event === "runEnded") receive = listener
      return off
    }),
  }
  const listener = vi.fn()
  const stop = packPageSessionEvents({ hub } as unknown as BladeClient).subscribe("own", listener, () => true)
  const data = { sessionId: "own", replayed: false, queued: false }
  receive({ ...data, status: "completed", sessionId: "other" })
  receive({ ...data, status: "completed", replayed: true })
  receive({ ...data, status: "completed", queued: true })
  receive({ ...data, status: "waiting_for_input" })
  receive({ ...data, status: "completed", chatRunId: "1" })
  receive({ ...data, status: "completed", chatRunId: "1" })
  receive({ ...data, status: "failed", chatRunId: "2" })
  receive({ ...data, status: "interrupted", chatRunId: "3" })
  expect(listener.mock.calls).toEqual([["completed"], ["failed"], ["stopped"]])
  expect(hub.watchStatus).toHaveBeenCalledWith("own")
  stop()
  expect(off).toHaveBeenCalledOnce()
  expect(unwatch).toHaveBeenCalledOnce()
})

it("delivers terminal records after submission, including when the whole run is replayed", async () => {
  const { BladeClient } = await import("@blade-hq/agent-client")
  const client = new BladeClient({ baseUrl: "https://blade.example" })
  const socket = client.socket()
  vi.spyOn(socket, "connect").mockReturnValue(socket)
  const listener = vi.fn()
  const adapter = packPageSessionEvents(client)
  let submitted = false
  const stop = adapter.subscribe("own", listener, () => submitted)
  const record = (seq: number, type: string, chatRunId: string) => ({
    type: "log:record", log_seq: seq,
    payload: { events: [{ type, payload: { chat_run_id: chatRunId, status: "completed" } }] },
  })
  const [receive] = socket.listeners("turn:events")
  const deliver = (seq: number, type: string, chatRunId: string, replayed: boolean) => {
    receive({ session_id: "own", replayed, events: [record(seq, type, chatRunId)] })
  }
  deliver(1, "chat:start", "old", true)
  deliver(2, "chat:end", "old", true)
  expect(listener).not.toHaveBeenCalled()
  submitted = true
  deliver(3, "chat:start", "drawing", false)
  deliver(4, "chat:end", "drawing", true)
  expect(listener.mock.calls).toEqual([["completed"]])
  deliver(5, "chat:end", "drawing", false)
  expect(listener.mock.calls).toEqual([["completed"]])
  receive({ session_id: "own", replayed: true, events: [
    record(6, "chat:start", "started-offline"),
    record(7, "chat:end", "started-offline"),
  ] })
  expect(listener.mock.calls).toEqual([["completed"], ["completed"]])
  deliver(8, "chat:start", "live", false)
  deliver(9, "chat:end", "live", false)
  deliver(10, "chat:end", "drawing", true)
  expect(listener).toHaveBeenCalledTimes(3)
  stop()
  const reopened = vi.fn()
  const close = adapter.subscribe("own", reopened, () => false)
  deliver(3, "chat:start", "drawing", true)
  deliver(4, "chat:end", "drawing", true)
  expect(reopened).not.toHaveBeenCalled()
  close()
  client.hub.disposeAll()
})
