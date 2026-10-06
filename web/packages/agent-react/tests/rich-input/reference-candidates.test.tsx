import type { BladeClient } from "@blade-hq/agent-client"
import { resetInputCaches } from "../../src/chat/runtime/input-cache-reset"
import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createReferenceCandidateController, type ReferenceCandidateSources } from "../../src/rich-input/lib/reference-candidates"
import { useReferenceCandidates } from "../../src/rich-input/use-reference-candidates"

const plugin = { kind: "plugin" as const, provider: "plugin" as const, plugin: "library", server: "main", id: "7", label: "同名", display_name: "知识库", name: "同名" }
const topic = { kind: "topicAsset" as const, topic_id: "t1", path: "report.md", name: "同名" }
const file = { path: "report.md", name: "同名", is_dir: false, created_at: 0 }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function sources(overrides: Partial<ReferenceCandidateSources> = {}): ReferenceCandidateSources {
  return { plugins: async () => [plugin], topics: async () => [topic], files: async () => [file], ...overrides }
}
afterEach(() => { vi.useRealTimers() })

describe("fixed reference candidate controller", () => {
  it("preserves mixed IDs/paths and fixed group order without matching labels", async () => {
    const controller = createReferenceCandidateController(() => ["identity", "t1"], sources())
    expect(await controller.query("同名")).toEqual([plugin, topic, file])
    controller.cancel()
  })
  it.each(["plugins", "topics", "files"] as const)("a slow %s source cannot hold back fast groups; publishes its late result", async (key) => {
    vi.useFakeTimers()
    const slow = deferred<never[]>()
    const controller = createReferenceCandidateController(() => ["u1"], sources({ [key]: () => slow.promise }))
    const pending = controller.query("report")
    await vi.advanceTimersByTimeAsync(300)
    const items = await pending
    expect(items).toHaveLength(2)
    const listener = vi.fn()
    controller.observe(items, listener)
    expect(listener.mock.lastCall?.[0].loading[key]).toBe(true)
    // Same shape test for all sources, with the appropriate fixed adapter result.
    slow.resolve(({ plugins: [plugin], topics: [topic], files: [file] }[key]) as never[])
    await vi.advanceTimersByTimeAsync(0)
    expect(listener.mock.lastCall?.[0].items).toEqual([plugin, topic, file])
    expect(listener.mock.lastCall?.[0].loading[key]).toBe(false)
    controller.cancel()
    expect(vi.getTimerCount()).toBe(0)
  })
  it("isolates rejected and synchronous-throwing sources and reports their errors", async () => {
    const error = new Error("source unavailable")
    const controller = createReferenceCandidateController(() => [], sources({
      plugins: () => { throw error }, topics: () => Promise.reject(error),
    }))
    const items = await controller.query("")
    expect(items).toEqual([file])
    const listener = vi.fn()
    controller.observe(items, listener)
    expect(listener.mock.lastCall?.[0].errors).toEqual({ plugins: error, topics: error })
    controller.cancel()
  })
  it("fences fast query changes and same-query close/reopen by request generation", async () => {
    vi.useFakeTimers()
    const old = deferred<typeof plugin[]>()
    const newPlugin = { ...plugin, id: "8" }
    let count = 0
    const controller = createReferenceCandidateController(() => ["u1"], sources({
      plugins: () => ++count === 1 ? old.promise : Promise.resolve([newPlugin]),
    }))
    const pending = controller.query("a")
    await vi.advanceTimersByTimeAsync(300)
    const oldItems = await pending
    const oldListener = vi.fn()
    controller.observe(oldItems, oldListener)
    controller.cancel()
    const nextQuery = controller.query("b")
    await vi.advanceTimersByTimeAsync(150)
    await nextQuery
    const currentQuery = controller.query("a")
    await vi.advanceTimersByTimeAsync(150)
    const currentItems = await currentQuery
    const currentListener = vi.fn()
    controller.observe(currentItems, currentListener)
    old.resolve([plugin])
    await vi.advanceTimersByTimeAsync(0)
    expect(currentListener.mock.lastCall?.[0].items).toEqual([newPlugin, topic, file])
    expect(currentListener).toHaveBeenCalledTimes(1)
    expect(oldListener.mock.lastCall?.[0].items).toEqual([])
    // Even stale render.onStart cannot attach to a newer request with the same text.
    controller.observe(oldItems, oldListener)
    expect(oldListener.mock.lastCall?.[0].items).toEqual([])
    controller.cancel()
  })
  it.each(["identity", "session", "topic"])("drops responses after changing %s even before an effect runs", async (part) => {
    vi.useFakeTimers()
    let scope = ["client", "identity", "session", "topic"]
    const late = deferred<typeof plugin[]>()
    const controller = createReferenceCandidateController(() => scope, sources({ plugins: () => late.promise }))
    const pending = controller.query("")
    scope = scope.map((value) => value === part ? "changed" : value)
    late.resolve([plugin])
    await vi.advanceTimersByTimeAsync(300)
    expect(await pending).toEqual([])
    const listener = vi.fn()
    controller.observe(await pending, listener)
    expect(listener.mock.lastCall?.[0].items).toEqual([])
  })
  it("captures late results arriving between query completion and menu observation", async () => {
    vi.useFakeTimers()
    const late = deferred<typeof plugin[]>()
    const controller = createReferenceCandidateController(() => [], sources({ plugins: () => late.promise }))
    const pending = controller.query("")
    await vi.advanceTimersByTimeAsync(300)
    const items = await pending
    late.resolve([plugin])
    await vi.advanceTimersByTimeAsync(0)
    const listener = vi.fn()
    controller.observe(items, listener)
    expect(listener.mock.lastCall?.[0].items).toEqual([plugin, topic, file])
    controller.cancel()
  })
})

describe("reference candidate hook lifecycle", () => {
  it("cancels a cookie-auth identity reset and unsubscribes when unmounted", async () => {
    const client = {} as BladeClient
    const { result, unmount } = renderHook(() => useReferenceCandidates(
      () => [client, null, null, "t1"], sources(),
    ))
    const items = await result.current.query("")
    const listener = vi.fn()
    result.current.observe(items, listener)
    act(() => resetInputCaches(client))
    expect(listener.mock.lastCall?.[0].items).toEqual([])
    unmount()
    // Exercise the exposed controller directly to prove the hook removed its reset subscription.
    const afterUnmount = await result.current.query("")
    result.current.observe(afterUnmount, listener)
    listener.mockClear()
    resetInputCaches(client)
    expect(listener).not.toHaveBeenCalled()
    result.current.cancel()
  })
  it("uses current host callbacks, clears displayed candidates on scope change and cancels on unmount", async () => {
    const pending = deferred<typeof plugin[]>()
    const client = {} as BladeClient
    const { result, rerender, unmount } = renderHook(({ identity, topicId }) => useReferenceCandidates(
      () => [client, identity, null, topicId],
      sources({ plugins: () => identity === "u1" ? Promise.resolve([plugin]) : pending.promise }),
    ), { initialProps: { identity: "u1", topicId: "t1" } })
    const controller = result.current
    const items = await act(() => controller.query(""))
    const listener = vi.fn()
    controller.observe(items, listener)
    rerender({ identity: "u2", topicId: "t2" })
    expect(result.current).toBe(controller)
    expect(listener.mock.lastCall?.[0].items).toEqual([])
    const query = controller.query("")
    unmount()
    expect(await query).toEqual([])
    pending.resolve([plugin])
  })
})
