import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { headlessHarness } from "./fixtures/headless-durable"

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "warn").mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe("headless cancellation uses the durable original request", () => {
  it("does not stop an unrelated latest execution when reception is unknown", async () => {
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 10 })
    const failure = expect(run).rejects.toMatchObject({ message: "headless run timed out after 10ms", detail: { stop_delivery: { status: "unconfirmed", chat_run_id: null } } })
    await h.ready(); h.ended("peer", { result: "unrelated" })
    await vi.advanceTimersByTimeAsync(10); await failure
    expect(h.sends[0].options.signal?.aborted).toBe(true)
    expect(h.session.stop).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
    expect(h.listeners()).toBe(0)
  })

  it("cancels the accepted pending item even when its ACK was lost", async () => {
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 10 })
    const failure = expect(run).rejects.toMatchObject({ detail: { stop_delivery: { status: "confirmed", chat_run_id: null } } })
    await h.ready(); h.accepted(0, null, "pending", false)
    await vi.advanceTimersByTimeAsync(10); await failure
    expect(h.session.cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith("item-0")
    expect(h.session.stop).not.toHaveBeenCalled()
  })

  it("resolves a claim winning cancellation, then stops only that actual execution", async () => {
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 10 })
    const failure = expect(run).rejects.toMatchObject({ detail: { stop_delivery: { status: "confirmed", chat_run_id: "claimed" } } })
    await h.ready(); h.accepted(0, null, "pending", false)
    h.session.cancelQueuedMessage.mockImplementationOnce(async () => { h.accepted(0, "claimed", "consumed", false); return { ok: false } })
    await vi.advanceTimersByTimeAsync(10); await failure
    expect(h.session.stop).toHaveBeenCalledExactlyOnceWith("claimed")
  })

  it.each([undefined, {}, { status: "error", chat_run_id: "mine" }, { status: "stopped", chat_run_id: "peer" }])("keeps malformed stop feedback unconfirmed: %j", async ack => {
    const h = headlessHarness()
    h.session.stop.mockResolvedValueOnce(ack as unknown as Record<string, unknown>)
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 10 })
    const failure = expect(run).rejects.toMatchObject({ detail: { stop_delivery: { status: "unconfirmed" } } })
    await h.ready(); h.accepted(); await vi.advanceTimersByTimeAsync(10); await failure
    expect(h.session.stop).toHaveBeenCalledExactlyOnceWith("mine")
  })

  it("bounds missing stop ACK by one cleanup deadline, preserving the timeout cause", async () => {
    const h = headlessHarness()
    h.session.stop.mockImplementationOnce(() => new Promise(() => {}))
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 10 })
    const failure = expect(run).rejects.toMatchObject({ message: "headless run timed out after 10ms", detail: { stop_delivery: { status: "unconfirmed", reason: "ack_timeout" } } })
    await h.ready(); h.accepted(); await vi.advanceTimersByTimeAsync(10)
    expect(h.holds()).toBe(1)
    await vi.advanceTimersByTimeAsync(35_000); await failure
    expect(h.holds()).toBe(0)
    expect(h.session.stop).toHaveBeenCalledTimes(1)
    expect(h.listeners()).toBe(0)
  })

  it("a timed out same-session call does not cancel or dispose its peer", async () => {
    const h = headlessHarness()
    const first = h.resource.runInSession("s1", "one", { timeoutMs: 10 })
    const failure = expect(first).rejects.toThrow("timed out")
    const peer = h.resource.runInSession("s1", "two", { timeoutMs: 1000 })
    await h.ready(); h.accepted(0, "first"); h.accepted(1, "peer")
    await vi.advanceTimersByTimeAsync(10); await failure
    expect(h.holds()).toBe(1)
    expect(h.session.stop).toHaveBeenCalledExactlyOnceWith("first")
    expect(h.sends[1].options.signal?.aborted).toBe(false)
    h.ended("peer", { result: "peer result" })
    expect(await peer).toBe("peer result")
    expect(h.holds()).toBe(0)
  })
})
