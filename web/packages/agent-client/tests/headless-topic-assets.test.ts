import { expect, it } from "vitest"
import { headlessHarness } from "./fixtures/headless-durable"

it("headless invokes the same send method with complete options and no inherited assets", async () => {
  const h = headlessHarness()
  const topicAssetRefs = [{ topic_id: "g1", path: "report.md" }]
  const run = h.resource.runInSession("s1", "summarize", { topicAssetRefs, requestId: "persisted-id" })
  await h.ready()
  expect(h.sends[0]).toMatchObject({ content: "summarize", options: { requestId: "persisted-id", headless: true, queueWhenRunning: true, topicAssetRefs } })
  h.accepted(); h.ended("mine"); expect(await run).toBe("done")
  const next = h.resource.runInSession("s1", "next")
  await h.ready(); h.accepted(1, "next-execution"); h.ended("next-execution")
  expect(await next).toBe("done")
  expect(h.sends[1].options.topicAssetRefs).toBeUndefined()
  expect(h.client.socket).not.toHaveBeenCalled()
})
