import { afterEach, describe, expect, it, vi } from "vitest"
import { headlessHarness } from "./fixtures/headless-durable"

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe("headless durable input and execution identities", () => {
  it.each([false, true])("reads its committed result with terminal before ACK=%s", async early => {
    const h = headlessHarness()
    const result = h.resource.runInSession("s1", "work", { schema: { type: "object" } })
    await h.ready()
    h.ended("old", { answer: "wrong" })
    if (early) { h.accepted(0, "mine", "consumed", false); h.ended("mine", { answer: 42, err_msg: "" }) }
    h.accepted()
    if (!early) h.ended("mine", { answer: 42, err_msg: "" })
    expect(await result).toEqual({ answer: 42 })
    expect(h.session.stop).not.toHaveBeenCalled()
    expect(h.client.socket).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
    expect(h.listeners()).toBe(0)
  })

  it("returns the exact execution from runWithSession", async () => {
    const h = headlessHarness()
    const run = h.resource.runWithSession("work")
    await h.ready(); h.accepted(0, "owned-execution"); h.ended("owned-execution")
    expect(await run).toEqual({ session_id: "s1", chat_run_id: "owned-execution", result: "done" })
  })

  it("keeps concurrent same-session peers separate and returns only its own holder", async () => {
    const h = headlessHarness()
    const first = h.resource.runInSession("s1", "one")
    const second = h.resource.runInSession("s1", "two")
    await h.ready()
    expect(h.holds()).toBe(2)
    h.accepted(0, "first"); h.accepted(1, "second"); h.ended("first", { result: "one" })
    expect(await first).toBe("one")
    expect(h.holds()).toBe(1)
    h.ended("second", { result: "two" })
    expect(await second).toBe("two")
    expect(h.client.hub.disposeAll).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
  })

  it("uses queue/recovery notifications to resolve the original queued input without polling", async () => {
    const h = headlessHarness()
    const result = h.resource.runInSession("s1", "queued", { requestId: "saved-request" })
    await h.ready(); h.accepted(0, null, "pending")
    await h.ready()
    const before = h.session.getDelivery.mock.calls.length
    h.ended("unrelated", { result: "wrong" })
    await h.ready()
    expect(h.client.sessions.getRunResult).not.toHaveBeenCalledWith("s1", "unrelated", expect.anything())
    h.accepted(0, "actual-execution", "consumed", false)
    h.results.set("actual-execution", { kind: "run_end", run_id: "actual-execution", status: "completed", structured_result: { result: "restored" } })
    h.state.connection = "disconnected"; h.changed()
    h.state.connection = "connected"; h.changed()
    expect(await result).toBe("restored")
    expect(h.session.getDelivery.mock.calls.length).toBeGreaterThan(before)
    expect(h.sends[0].options.requestId).toBe("saved-request")
  })

  it("rechecks an event arriving while a durable lookup is pending", async () => {
    const h = headlessHarness()
    let release!: () => void
    const blocked = new Promise<void>(done => { release = done })
    h.client.sessions.getRunResult.mockImplementationOnce(async () => { await blocked; return null })
    const run = h.resource.runInSession("s1", "work")
    await h.ready(); h.accepted(); await h.ready()
    h.ended("mine", { result: "committed during query" }); release()
    expect(await run).toBe("committed during query")
  })

  it.each(["receipt", "result"])("retries a failed terminal %s lookup without requiring another notification", async lookup => {
    vi.useFakeTimers()
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work")
    await h.ready(); h.accepted(); await h.ready()
    if (lookup === "receipt") h.session.getDelivery.mockRejectedValueOnce(new Error("temporary network failure"))
    else h.client.sessions.getRunResult.mockRejectedValueOnce(new Error("temporary network failure"))
    h.ended("mine", { result: "committed" })
    await h.ready()
    await vi.advanceTimersByTimeAsync(250)
    expect(await run).toBe("committed")
    expect(h.session.stop).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
    expect(h.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("bounds repeated failed observations by the original timeout and clears retry timers", async () => {
    vi.useFakeTimers()
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work", { timeoutMs: 1000 })
    const failed = expect(run).rejects.toThrow("timed out after 1000ms")
    await h.ready(); h.accepted(); await h.ready()
    h.client.sessions.getRunResult.mockRejectedValue(new Error("temporary network failure"))
    h.ended("mine")
    await h.ready()
    await vi.advanceTimersByTimeAsync(1000)
    await failed
    expect(h.holds()).toBe(0)
    expect(h.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("rejects a committed failed result and never substitutes another run", async () => {
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "work")
    const failure = expect(run).rejects.toThrow("actual error")
    await h.ready(); h.accepted(); h.ended("mine", { err_msg: "actual error" }, "failed")
    await failure
    expect(h.session.stop).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
  })

  it("a definitive rejected input releases its holder without stopping a peer", async () => {
    const h = headlessHarness()
    const run = h.resource.runInSession("s1", "rejected")
    const failure = expect(run).rejects.toThrow("invalid input")
    await h.ready(); h.sends[0].resolve({ requestId: h.sends[0].options.requestId!, status: "rejected", message: "invalid input" })
    await failure
    expect(h.session.stop).not.toHaveBeenCalled()
    expect(h.holds()).toBe(0)
  })
})
