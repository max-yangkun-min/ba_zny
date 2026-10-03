import { describe, expect, it, vi } from "vitest"
import type { BladeClient } from "../src/blade-client"
import { HeadlessResource } from "../src/resources/headless"

describe("headless topic references", () => {
  it("forwards explicit assets in an existing session without inheriting them", async () => {
    const handlers = new Map<string, (data: unknown) => void>()
    const sent: unknown[] = []
    const socket = {
      connected: true,
      on: (name: string, handler: (data: unknown) => void) => handlers.set(name, handler),
      off: (name: string) => handlers.delete(name),
      emit: vi.fn((name: string, data: unknown, ack?: (result: unknown) => void) => {
        if (name !== "chat:send") return
        sent.push(data)
        ack?.({ status: "accepted", chat_run_id: "run1" })
        queueMicrotask(() => handlers.get("chat:end")?.({ session_id: "s1", chat_run_id: "run1", status: "completed", result: { result: "done" } }))
      }),
    }
    const resource = new HeadlessResource({ socket: () => socket } as unknown as BladeClient)
    const topicAssetRefs = [{ topic_id: "g1", path: "report.md" }]
    expect(await resource.runInSession("s1", "summarize", { topicAssetRefs })).toBe("done")
    expect(sent[0]).toMatchObject({ session_id: "s1", message: "summarize", topic_asset_refs: topicAssetRefs })
    await resource.runInSession("s1", "next")
    expect(sent[1]).toMatchObject({ topic_asset_refs: undefined })
  })
})
