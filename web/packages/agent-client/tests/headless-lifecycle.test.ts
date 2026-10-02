import { afterEach, describe, expect, it, vi } from "vitest"
import type { BladeClient } from "../src/blade-client"
import { HeadlessResource } from "../src/resources/headless"

function harness() {
  type Handler = (...args: unknown[]) => void
  const handlers = new Map<string, Set<Handler>>()
  let acknowledge: ((payload: unknown) => void) | undefined
  const acknowledgements: ((payload: unknown) => void)[] = []
  const socket = {
    connected: true,
    on(name: string, handler: Handler) {
      const group = handlers.get(name) ?? new Set()
      group.add(handler)
      handlers.set(name, group)
    },
    off(name: string, handler: Handler) { handlers.get(name)?.delete(handler) },
    emit: vi.fn((name: string, _payload: unknown, callback?: (payload: unknown) => void) => {
      if (name === "chat:stop") callback?.({ status: "stopping" })
      if (name === "chat:send") {
        acknowledge = callback
        if (callback) acknowledgements.push(callback)
      }
    }),
  }
  const emit = (name: string, payload?: unknown) => {
    for (const handler of [...handlers.get(name) ?? []]) handler(payload)
  }
  const record = (seq: number, run: string, status: string, result?: unknown) => emit("turn:events", {
    session_id: "s1", replayed: true,
    events: [{ type: "log:record", log_seq: seq, payload: {
      kind: status === "running" ? "run_start" : "run_end",
      events: [{ type: status === "running" ? "chat:start" : "chat:end", payload: {
        chat_run_id: run, status, result, finish_reason: "terminal_tool", duration_ms: 12,
      } }],
    } }],
  })
  return {
    resource: new HeadlessResource({ socket: () => socket, sessions: { createSessionWithRequest: async () => ({ session_id: "s1" }) } } as unknown as BladeClient), socket, emit, record,
    ack: (payload: unknown = { status: "accepted", chat_run_id: "mine" }) => acknowledge?.(payload),
    ackAt: (index: number, payload: unknown) => acknowledgements[index]?.(payload),
    ready: async () => { await Promise.resolve() },
    stops: () => socket.emit.mock.calls.filter(([event]) => event === "chat:stop"),
  }
}

afterEach(() => vi.useRealTimers())

describe("headless durable lifecycle", () => {
  it.each([false, true])("accepts the matching result with terminal before ACK=%s", async (early) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { schema: { type: "object" } })
    await h.ready()
    h.record(1, "old", "running")
    h.record(2, "old", "completed", { answer: "old" })
    if (!early) h.ack()
    h.record(3, "mine", "running")
    h.record(4, "mine", "completed", { answer: 42, err_msg: "" })
    if (early) h.ack()
    expect(await result).toEqual({ answer: 42 })
    expect(h.stops()).toEqual([])
  })

  it("returns the server run identity from runWithSession", async () => {
    const h = harness()
    const result = h.resource.runWithSession("work")
    await h.ready()
    await h.ready()
    h.ack()
    h.record(1, "mine", "completed", { result: "done" })
    expect(await result).toEqual({ session_id: "s1", chat_run_id: "mine", result: "done" })
  })

  it.each(["failed", "interrupted", "paused"])("rejects %s without stopping another run", async (status) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const rejected = expect(result).rejects.toMatchObject({ detail: { chat_run_id: "mine" } })
    await h.ready()
    h.ack()
    h.record(1, "mine", status, { err_msg: "rejected" })
    await rejected
    expect(h.stops()).toEqual([])
  })

  it.each([false, true])("timeout targets only its ACK run, late ACK=%s", async (late) => {
    vi.useFakeTimers()
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 15 })
    const rejected = expect(result).rejects.toThrow("timed out")
    await h.ready()
    if (!late) h.ack()
    // A different run starting must not change the timeout's stop target.
    h.record(1, "next", "running")
    await vi.advanceTimersByTimeAsync(15)
    if (late) {
      expect(h.stops()).toEqual([])
      h.ack()
    }
    await rejected
    expect(h.stops()).toHaveLength(1)
    expect(h.stops()[0]?.[1]).toEqual({ session_id: "s1", chat_run_id: "mine" })
    h.ack()
    expect(h.stops()).toHaveLength(1)
  })

  it("reconnects from the durable cursor and ignores replay duplicates", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    await h.ready()
    h.ack()
    h.record(1, "mine", "running")
    h.emit("disconnect")
    expect(h.stops()).toEqual([])
    h.emit("connect")
    expect(h.socket.emit).toHaveBeenLastCalledWith("session:subscribe", {
      session_id: "s1", event_format: "raw", after_log_seq: 1,
    })
    h.record(1, "mine", "failed", { err_msg: "duplicate" })
    h.record(2, "mine", "completed", { result: "done", err_msg: "" })
    expect(await result).toBe("done")
    expect(h.stops()).toEqual([])
  })

  it("keeps native bare lifecycle with the server-owned identity", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    await h.ready()
    h.emit("chat:end", { session_id: "s1", chat_run_id: "old", status: "completed", result: { result: "old" } })
    h.emit("chat:start", { session_id: "s1", chat_run_id: "mine" })
    h.emit("chat:end", { session_id: "s1", chat_run_id: "mine", status: "completed", result: { result: "native" } })
    h.ack()
    expect(await result).toBe("native")
  })

  it("buffers its preparation failure and ignores unrelated errors", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const rejected = expect(result).rejects.toThrow("prepare failed")
    await h.ready()
    h.emit("system:error", { session_id: "s1", chat_run_id: "other", message: "wrong error" })
    h.emit("system:error", { session_id: "s1", chat_run_id: "mine", message: "prepare failed" })
    h.ack()
    await rejected
    expect(h.stops()).toEqual([])
  })

  it.each([undefined, null, {}])("preserves scoped validation error on empty ACK %j", async (ack) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const error = { session_id: "s1", message: "Invalid runtime_env" }
    const rejected = expect(result).rejects.toMatchObject({
      name: "HeadlessError", message: error.message,
      detail: { session_id: "s1", chat_run_id: null, event: error },
    })
    await h.ready()
    h.emit("system:error", { session_id: "s1", chat_run_id: "other", message: "wrong run" })
    h.emit("system:error", error)
    h.emit("system:error", { session_id: "s1", message: "later error" })
    // An error alone cannot settle an accepted peer or this unacknowledged call.
    expect(h.socket.emit.mock.calls.filter(([event]) => event === "session:unsubscribe")).toHaveLength(0)
    h.ackAt(0, ack)
    await rejected
    expect(h.stops()).toEqual([])
    expect(h.socket.emit.mock.calls.filter(([event]) => event === "session:unsubscribe")).toHaveLength(1)
  })

  it.each([
    { session_id: "s1", chat_run_id: "other", message: "wrong run" },
    { session_id: "other-session", message: "wrong session" },
    { message: "unscoped error" },
    { session_id: "s1", chat_run_id: 42, message: "malformed run identity" },
  ])("does not adopt unrelated validation error %j", async (error) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const rejected = expect(result).rejects.toThrow("headless run was not accepted")
    await h.ready()
    h.emit("system:error", error)
    h.ackAt(0, undefined)
    await rejected
    expect(h.stops()).toEqual([])
  })

  it.each([
    { ack: { status: "error", message: "ACK rejection" }, message: "ACK rejection" },
    { ack: { status: "accepted" }, message: "headless run acknowledgement has no run ID" },
    { ack: { ok: true }, message: "headless run was not accepted" },
  ])("retains nonempty ACK precedence for $ack", async ({ ack, message }) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const rejected = expect(result).rejects.toThrow(message)
    await h.ready()
    h.emit("system:error", { session_id: "s1", message: "buffered validation error" })
    h.ackAt(0, ack)
    await rejected
    expect(h.stops()).toEqual([])
  })

  it("drops runless errors on an accepted ACK and after acceptance", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    await h.ready()
    h.emit("system:error", { session_id: "s1", message: "another request rejected" })
    h.ack()
    h.emit("system:error", { session_id: "s1", message: "later request rejected" })
    h.record(1, "mine", "running")
    h.record(2, "mine", "completed", { result: "done" })
    expect(await result).toBe("done")
    expect(h.stops()).toEqual([])
  })

  it("keeps an accepted same-session peer alive through validation rejection", async () => {
    const h = harness()
    const first = h.resource.runInSession("s1", "first")
    await h.ready()
    h.ackAt(0, { status: "accepted", chat_run_id: "first" })
    h.record(1, "first", "running")
    const second = h.resource.runInSession("s1", "invalid request")
    const rejected = expect(second).rejects.toThrow("Invalid runtime_env")
    await h.ready()
    h.emit("system:error", { session_id: "s1", message: "Invalid runtime_env" })
    h.ackAt(1, undefined)
    await rejected
    expect(h.socket.emit.mock.calls.filter(([event]) => event === "session:unsubscribe")).toHaveLength(0)
    h.record(2, "first", "completed", { result: "first result" })
    expect(await first).toBe("first result")
    expect(h.stops()).toEqual([])
  })

  it.each([false, true])("timeout clears validation errors before a late accepted ACK=%s", async (accepted) => {
    vi.useFakeTimers()
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 15 })
    const rejected = expect(result).rejects.toThrow("timed out")
    await h.ready()
    h.emit("system:error", { session_id: "s1", message: "validation error before ACK" })
    await vi.advanceTimersByTimeAsync(15)
    const ack = accepted ? { status: "accepted", chat_run_id: "mine" } : undefined
    h.ackAt(0, ack)
    h.ackAt(0, ack)
    await rejected
    expect(h.stops()).toHaveLength(accepted ? 1 : 0)
    if (accepted) expect(h.stops()[0]?.[1]).toEqual({ session_id: "s1", chat_run_id: "mine" })
  })

  it.each(["rejected", "interrupted"])("a second %s call cannot unsubscribe the first", async (outcome) => {
    const h = harness()
    const first = h.resource.runInSession("s1", "first")
    await h.ready()
    h.ackAt(0, { status: "accepted", chat_run_id: "first" })
    h.record(1, "first", "running")
    const second = h.resource.runInSession("s1", "second")
    const rejected = expect(second).rejects.toThrow()
    await h.ready()
    h.emit("connect")
    // The newly attached call has no cursor yet; restoring only the first
    // call's cursor could skip the second call's already persisted result.
    expect(h.socket.emit).toHaveBeenLastCalledWith("session:subscribe", { session_id: "s1", event_format: "raw" })
    if (outcome === "rejected") h.ackAt(1, { status: "error", message: "busy" })
    else {
      h.ackAt(1, { status: "accepted", chat_run_id: "second" })
      h.record(2, "second", "interrupted", { result: "must not succeed" })
    }
    await rejected
    expect(h.socket.emit.mock.calls.filter(([event]) => event === "session:unsubscribe")).toHaveLength(0)
    h.record(3, "first", "completed", { result: "first result" })
    expect(await first).toBe("first result")
    expect(h.socket.emit.mock.calls.filter(([event]) => event === "session:unsubscribe")).toHaveLength(1)
    expect(h.stops()).toEqual([])
  })

  it.each([{ status: "error", message: "busy" }, { status: "accepted" }, undefined])("rejects invalid ACK %j without session-wide stop", async (ack) => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work")
    const rejected = expect(result).rejects.toThrow()
    await h.ready()
    h.ack(ack ?? null)
    await rejected
    expect(h.stops()).toEqual([])
  })
})
