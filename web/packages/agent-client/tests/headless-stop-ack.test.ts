import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BladeClient } from "../src/blade-client"
import { HeadlessError, HeadlessResource } from "../src/resources/headless"

function harness() {
  type Handler = (...args: unknown[]) => void
  const handlers = new Map<string, Set<Handler>>()
  const sends: Handler[] = []
  const stops: Handler[] = []
  const socket = {
    connected: true,
    on(name: string, handler: Handler) {
      const group = handlers.get(name) ?? new Set()
      group.add(handler)
      handlers.set(name, group)
    },
    off(name: string, handler: Handler) { handlers.get(name)?.delete(handler) },
    emit: vi.fn((name: string, _payload: unknown, callback?: Handler) => {
      if (callback && name === "chat:send") sends.push(callback)
      if (callback && name === "chat:stop") stops.push(callback)
    }),
  }
  const emit = (name: string, payload?: unknown) => {
    for (const handler of [...handlers.get(name) ?? []]) handler(payload)
  }
  return {
    resource: new HeadlessResource({ socket: () => socket } as unknown as BladeClient), socket, emit,
    ackSend: (index = 0, ack: unknown = { status: "accepted", chat_run_id: "mine" }) => sends[index]?.(ack),
    ackStop: (ack: unknown = { status: "stopping", chat_run_id: "mine" }, index = 0) => stops[index]?.(ack),
    calls: (name: string) => socket.emit.mock.calls.filter(([event]) => name === event),
    disconnect: () => { socket.connected = false; emit("disconnect", "transport close") },
    listenerCount: () => [...handlers.values()].reduce((total, group) => total + group.size, 0),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function timingOut(accepted = true) {
  const h = harness()
  let error: unknown
  const result = h.resource.runInSession("s1", "work", { timeoutMs: 10 }).catch((caught) => {
    error = caught
    return caught as HeadlessError
  })
  await vi.advanceTimersByTimeAsync(0)
  if (accepted) h.ackSend()
  await vi.advanceTimersByTimeAsync(10)
  return { ...h, result, error: () => error }
}

function expectReleased(h: Awaited<ReturnType<typeof timingOut>>) {
  expect(h.calls("session:unsubscribe")).toHaveLength(1)
  expect(h.listenerCount()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
}

describe("headless stop ACK cleanup", () => {
  it.each(["stopping", "stopped", "idle", "done", "interrupted"])("confirms %s feedback without claiming terminal completion", async (status) => {
    const h = await timingOut()
    expect(h.error()).toBeUndefined()
    expect(h.calls("session:unsubscribe")).toEqual([])
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("chat:stop")[0]?.[1]).toEqual({ session_id: "s1", chat_run_id: "mine" })
    // A late terminal must not replace the original timeout or close its ACK route.
    h.emit("chat:end", { session_id: "s1", chat_run_id: "mine", status: "completed", result: { result: "too late" } })
    h.ackStop({ status, chat_run_id: "mine" })
    const error = await h.result
    expect(error).toBeInstanceOf(HeadlessError)
    expect(error).toMatchObject({ message: "headless run timed out after 10ms", detail: {
      session_id: "s1", chat_run_id: "mine",
      stop_delivery: { status: "confirmed", phase: "stop_ack", chat_run_id: "mine", ack: { status, chat_run_id: "mine" } },
    } })
    expect(console.warn).not.toHaveBeenCalled()
    expectReleased(h)
    h.ackStop({ status, chat_run_id: "mine" })
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
  })

  it("accepts a native ACK with no run ID", async () => {
    const h = await timingOut()
    h.ackStop({ status: "stopping" })
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "confirmed" } } })
    expectReleased(h)
  })

  it.each([
    { status: "error", message: "runner unavailable" },
    { status: "rejected" },
    { status: "accepted" },
    { status: "stopping", ok: false },
    { status: "stopping", chat_run_id: "other" },
    { status: "stopping", chat_run_id: null },
    { status: "stopping", chat_run_id: "" },
    { status: "stopping", chat_run_id: 42 },
    {}, { status: {} }, null, false, "stopping",
  ])("warns with caller-visible feedback for unconfirmed ACK %j", async (ack) => {
    const h = await timingOut()
    h.ackStop(ack)
    expect(await h.result).toMatchObject({ message: "headless run timed out after 10ms", detail: {
      stop_delivery: { status: "unconfirmed", phase: "stop_ack", reason: "invalid_stop_ack", ack },
    } })
    expect(console.warn).toHaveBeenCalledTimes(1)
    expectReleased(h)
    h.ackSend()
    h.ackStop({ status: "stopping" })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
  })

  it("treats an undefined stop ACK as malformed rather than confirmed", async () => {
    const h = await timingOut()
    h.calls("chat:stop")[0]?.[2]?.(undefined)
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "invalid_stop_ack" } } })
    expectReleased(h)
  })

  it("waits 35s for missing stop feedback, then reports uncertainty once without retry", async () => {
    const h = await timingOut()
    await vi.advanceTimersByTimeAsync(34_999)
    expect(h.error()).toBeUndefined()
    expect(h.calls("session:unsubscribe")).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "ack_timeout" } } })
    expect(console.warn).toHaveBeenCalledTimes(1)
    expectReleased(h)
    h.ackSend()
    h.ackStop()
    await vi.advanceTimersByTimeAsync(35_000)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it("settles a disconnected ACK as unknown without sending on reconnect", async () => {
    const h = await timingOut()
    h.disconnect()
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "disconnected" } } })
    expectReleased(h)
    h.socket.connected = true
    h.emit("connect")
    h.ackSend()
    expect(h.calls("chat:stop")).toHaveLength(1)
  })

  it("does not queue a stop when already disconnected at timeout", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 10 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend()
    h.disconnect()
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "disconnected" } } })
    expect(h.calls("chat:stop")).toEqual([])
    expect(h.listenerCount()).toBe(0)
  })

  it("holds the owner route through a late send ACK and its stop ACK", async () => {
    const h = await timingOut(false)
    expect(h.calls("chat:stop")).toEqual([])
    expect(h.calls("session:unsubscribe")).toEqual([])
    await vi.advanceTimersByTimeAsync(100)
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toEqual([])
    expect(h.error()).toBeUndefined()
    h.ackSend(0, { status: "accepted", chat_run_id: "other" })
    h.ackStop()
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "confirmed", chat_run_id: "mine" } } })
    expect(h.calls("chat:stop")).toHaveLength(1)
    expectReleased(h)
  })

  it("shares one total 35s deadline between send-ACK waiting and stop feedback", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(34_000)
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(h.error()).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", phase: "stop_ack", reason: "ack_timeout" } } })
    expectReleased(h)
  })

  it("never sends a session-wide stop when no send ACK arrives", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(35_000)
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", phase: "send_ack", reason: "ack_timeout", chat_run_id: null } } })
    expect(h.calls("chat:stop")).toEqual([])
    expectReleased(h)
  })

  it("keeps a post-deadline targeted attempt bounded and preserves the settled error", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(35_000)
    const originalError = await h.result
    expectReleased(h)
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.error()).toBe(originalError)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(34_999)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(originalError).toMatchObject({ message: "headless run timed out after 10ms", detail: {
      stop_delivery: { status: "unconfirmed", phase: "stop_ack", reason: "ack_timeout", chat_run_id: "mine", late: true },
    } })
    expect(h.calls("session:unsubscribe")).toHaveLength(2)
    h.ackSend()
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("reports late feedback and releases its lease when caller detail is frozen", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(35_000)
    const originalError = await h.result
    if (!(originalError instanceof HeadlessError)) throw new Error("expected timeout error")
    Object.freeze(originalError.detail)
    Object.freeze(originalError)
    h.ackSend()
    expect(h.calls("chat:stop")).toHaveLength(1)
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.error()).toBe(originalError)
    expect(originalError).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", phase: "send_ack" } } })
    expect(console.warn).toHaveBeenLastCalledWith(
      "[agent-client] late headless stop delivery confirmed; error detail is read-only",
      expect.objectContaining({ status: "confirmed", chat_run_id: "mine", late: true }),
    )
    expect(h.calls("session:unsubscribe")).toHaveLength(2)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not reopen transport for an accepted post-deadline ticket", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(35_000)
    await h.result
    h.disconnect()
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("chat:stop")).toEqual([])
    expectReleased(h)
  })

  it.each([false, true])("a finishing peer cannot destroy an ACK route, post-deadline=%s", async (postDeadline) => {
    const h = await timingOut(!postDeadline)
    if (postDeadline) {
      await vi.advanceTimersByTimeAsync(35_000)
      await h.result
    }
    const peer = h.resource.runInSession("s1", "peer", { timeoutMs: 100_000 })
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend(1, { status: "accepted", chat_run_id: "peer" })
    if (postDeadline) {
      h.ackSend()
      await vi.advanceTimersByTimeAsync(0)
    }
    h.emit("chat:end", { session_id: "s1", chat_run_id: "peer", status: "completed", result: { result: "peer result" } })
    expect(await peer).toBe("peer result")
    expect(h.calls("session:unsubscribe")).toHaveLength(postDeadline ? 1 : 0)
    expect(h.calls("chat:stop")[0]?.[1]).toEqual({ session_id: "s1", chat_run_id: "mine" })
    h.ackStop()
    await h.result
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("session:unsubscribe")).toHaveLength(postDeadline ? 2 : 1)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("takes late-ticket ownership before a peer ends in the same turn", async () => {
    const h = await timingOut(false)
    await vi.advanceTimersByTimeAsync(35_000)
    await h.result
    const peer = h.resource.runInSession("s1", "peer", { timeoutMs: 100_000 })
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend(1, { status: "accepted", chat_run_id: "peer" })
    // These events may be decoded from the same transport payload. Do not
    // yield to promises/timers between the late ticket and peer completion.
    h.ackSend()
    h.emit("chat:end", { session_id: "s1", chat_run_id: "peer", status: "completed", result: { result: "peer result" } })
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(await peer).toBe("peer result")
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("session:unsubscribe")).toHaveLength(2)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("stopping one call does not unsubscribe or settle its still-active peer", async () => {
    const h = await timingOut()
    const peer = h.resource.runInSession("s1", "peer", { timeoutMs: 100_000 })
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend(1, { status: "accepted", chat_run_id: "peer" })
    h.ackStop()
    await h.result
    expect(h.calls("session:unsubscribe")).toEqual([])
    h.emit("chat:end", { session_id: "s1", chat_run_id: "peer", status: "completed", result: { result: "peer result" } })
    expect(await peer).toBe("peer result")
    expectReleased(h)
  })

  it("accepts feedback just before the cleanup deadline", async () => {
    const h = await timingOut()
    await vi.advanceTimersByTimeAsync(34_999)
    h.ackStop()
    expect(await h.result).toMatchObject({ detail: { stop_delivery: { status: "confirmed" } } })
    await vi.advanceTimersByTimeAsync(1)
    expectReleased(h)
    expect(console.warn).not.toHaveBeenCalled()
  })

  it("handles a ticket at the exhausted deadline with one late attempt", async () => {
    const h = await timingOut(false)
    // Advance wall time without running timers, so the ACK wins the event-loop
    // ordering but leaves no cleanup budget for its stop.
    vi.setSystemTime(Date.now() + 35_000)
    h.ackSend()
    await vi.advanceTimersByTimeAsync(0)
    const originalError = await h.result
    expect(originalError).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "ack_timeout" } } })
    expect(h.calls("session:unsubscribe")).toHaveLength(0)
    expect(h.calls("chat:stop")).toHaveLength(1)
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(originalError).toMatchObject({ detail: { stop_delivery: { status: "confirmed", late: true } } })
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("retains an at-deadline ticket when a peer ends before cleanup resumes", async () => {
    const h = await timingOut(false)
    const peer = h.resource.runInSession("s1", "peer", { timeoutMs: 100_000 })
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend(1, { status: "accepted", chat_run_id: "peer" })
    // Deliver the ACK at the exact deadline while the initial cleanup is
    // still pending, followed by the peer event in the same decoding turn.
    vi.setSystemTime(Date.now() + 35_000)
    h.ackSend()
    h.emit("chat:end", { session_id: "s1", chat_run_id: "peer", status: "completed", result: { result: "peer result" } })
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(0)
    expect(await peer).toBe("peer result")
    const originalError = await h.result
    expect(originalError).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "ack_timeout" } } })
    expect(h.calls("session:unsubscribe")).toHaveLength(0)
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(originalError).toMatchObject({ detail: { stop_delivery: { status: "confirmed", late: true } } })
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("bounds simultaneous missing ACK cleanups concurrently instead of serially", async () => {
    const h = harness()
    const first = h.resource.runInSession("s1", "first", { timeoutMs: 10 }).catch((error) => error)
    const second = h.resource.runInSession("s1", "second", { timeoutMs: 10 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend(0, { status: "accepted", chat_run_id: "first" })
    h.ackSend(1, { status: "accepted", chat_run_id: "second" })
    await vi.advanceTimersByTimeAsync(10)
    expect(h.calls("chat:stop")).toHaveLength(2)
    expect(h.calls("session:unsubscribe")).toEqual([])
    await vi.advanceTimersByTimeAsync(35_000)
    expect(await first).toMatchObject({ detail: { stop_delivery: { reason: "ack_timeout", chat_run_id: "first" } } })
    expect(await second).toMatchObject({ detail: { stop_delivery: { reason: "ack_timeout", chat_run_id: "second" } } })
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(h.listenerCount()).toBe(0)
  })

  it("reports a thrown stop emit without replacing the original timeout", async () => {
    const h = harness()
    const emit = h.socket.emit.getMockImplementation()!
    h.socket.emit.mockImplementation((name, payload, ack) => {
      if (name === "chat:stop") throw new Error("transport unavailable")
      emit(name, payload, ack)
    })
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 10 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend()
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toMatchObject({ message: "headless run timed out after 10ms", detail: {
      stop_delivery: { status: "unconfirmed", reason: "emit_failed", error: { message: "transport unavailable" } },
    } })
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([false, true])("consumes final unsubscribe failures without an unhandled rejection, late=%s", async (late) => {
    const h = await timingOut(!late)
    if (late) {
      await vi.advanceTimersByTimeAsync(35_000)
      await h.result
    }
    const emit = h.socket.emit.getMockImplementation()!
    h.socket.emit.mockImplementation((name, payload, ack) => {
      if (name === "session:unsubscribe") throw new Error("unsubscribe unavailable")
      emit(name, payload, ack)
    })
    if (late) h.ackSend()
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    const error = await h.result
    expect(error).toBeInstanceOf(HeadlessError)
    expect(error).toMatchObject({ message: "headless run timed out after 10ms" })
    if (late) {
      expect(console.warn).toHaveBeenLastCalledWith("[agent-client] headless stop delivery unconfirmed; the run may still be active",
        expect.objectContaining({ session_id: "s1", chat_run_id: "mine", reason: "cleanup_failed", late: true, error: expect.any(Error) }))
    } else {
      expect(error).toMatchObject({ detail: { stop_delivery: { status: "unconfirmed", reason: "cleanup_failed" } } })
    }
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("consumes release failure when already disconnected at cleanup entry", async () => {
    const h = harness()
    const emit = h.socket.emit.getMockImplementation()!
    h.socket.emit.mockImplementation((name, payload, ack) => {
      if (name === "session:unsubscribe") throw new Error("outgoing listener failed while offline")
      emit(name, payload, ack)
    })
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 10 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend()
    h.disconnect()
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toMatchObject({ message: "headless run timed out after 10ms", detail: {
      stop_delivery: { status: "unconfirmed", reason: "disconnected" },
    } })
    expect(h.calls("chat:stop")).toHaveLength(0)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("holds the original lease when ACK is first in the true deadline timer queue", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 10 }).catch((error) => error)
    // Register before the runtime timeout creates its cleanup timer, so this
    // ACK is delivered at the same deadline first, without shifting the clock.
    setTimeout(() => h.ackSend(), 35_010)
    await vi.advanceTimersByTimeAsync(35_010)
    expect(await result).toMatchObject({ message: "headless run timed out after 10ms" })
    expect(h.socket.emit.mock.calls.map(([name]) => name)).toEqual(["session:subscribe", "chat:send", "chat:stop"])
    h.ackStop()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("preserves the original system error and joins racing timeout cleanup", async () => {
    const h = harness()
    const result = h.resource.runInSession("s1", "work", { timeoutMs: 2_000 }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    h.ackSend()
    h.emit("chat:start", { session_id: "s1", chat_run_id: "mine" })
    const event = { session_id: "s1", chat_run_id: "mine", message: "executor failed", code: "BROKEN" }
    h.emit("system:error", event)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.calls("chat:stop")).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    h.ackStop({ status: "error", message: "stop rejected" })
    const error = await result
    expect(error).toBeInstanceOf(HeadlessError)
    expect(error.message).toBe("executor failed")
    expect(error.detail.event).toBe(event)
    expect(error.detail.stop_delivery).toMatchObject({ status: "unconfirmed", ack: { message: "stop rejected" } })
    expect(h.calls("chat:stop")).toHaveLength(1)
    expect(h.calls("session:unsubscribe")).toHaveLength(1)
    expect(h.listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
