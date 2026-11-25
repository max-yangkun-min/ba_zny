import { beforeEach, expect, it, vi } from "vitest"
import { sendPackSessionMessage } from "./pack-page-send"

const mocks = vi.hoisted(() => ({
  mode: "executing",
  send: vi.fn(async (_message: string, _options: Record<string, unknown>) => ({ status: "accepted" })),
}))

vi.mock("@/agent/runtime/session-actions", () => ({
  withSession: (_sid: string, run: (session: unknown) => Promise<boolean>) => run({
    send: mocks.send,
    getState: () => ({
      status: "waiting_for_input",
      turns: [{ role: "assistant", tool_calls: [{ id: "question", status: "awaiting_answer", tool_name: "AskUserQuestion" }] }],
    }),
  }),
}))
vi.mock("@/agent/stores/session-store", () => ({ getSessionMode: () => mocks.mode }))

beforeEach(() => {
  mocks.mode = "executing"
  mocks.send.mockClear()
})

it("keeps a scoped input identity and replayable options across keyed retries", async () => {
  const signal = new AbortController().signal
  await sendPackSessionMessage("alice", "cases", "s1", "稍后整理材料", signal, "request")
  mocks.mode = "planning"
  await sendPackSessionMessage("alice", "cases", "s1", "稍后整理材料", signal, "request")
  await sendPackSessionMessage("bob", "cases", "s1", "稍后整理材料", signal, "request")
  await sendPackSessionMessage("alice", "other-pack", "s1", "稍后整理材料", signal, "request")

  const [first, retry, otherUser, otherPack] = mocks.send.mock.calls.map(([, options]) => options)
  expect(first).toEqual({ requestId: expect.stringMatching(/^pack:[0-9a-f]{64}$/), signal, queueWhenRunning: true, releaseNativeWait: false })
  expect(retry).toEqual(first)
  expect(new Set([first?.requestId, otherUser?.requestId, otherPack?.requestId]).size).toBe(3)
})

it("keeps unkeyed input independent of the composer mode and leaves a pending question alone", async () => {
  mocks.mode = "planning"
  const signal = new AbortController().signal
  await sendPackSessionMessage("alice", "cases", "s1", "另一个待办", signal)
  expect(mocks.send).toHaveBeenLastCalledWith("另一个待办", expect.objectContaining({
    receivedAt: expect.any(String),
    queueWhenRunning: true,
    releaseNativeWait: false,
  }))
  const options = mocks.send.mock.lastCall?.[1]
  expect(options).not.toHaveProperty("mode")
  expect(options).not.toHaveProperty("requestId")
  expect(options).not.toHaveProperty("askUserAnswer")
})
