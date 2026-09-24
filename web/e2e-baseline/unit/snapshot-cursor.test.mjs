// REST 快照的帧游标：请求期间到达的帧不能让快照挂到偏后的游标。运行：pnpm test:unit
import assert from "node:assert/strict"
import { test } from "node:test"
import { takeStableSnapshot } from "../lib/snapshot-cursor.mjs"

/** 模拟录制客户端：frames 是已收到的帧数，arrivals[i] 是第 i 次请求在途期间到达的帧数。 */
function simulate(arrivals) {
  let frames = 10
  let call = 0
  return {
    countFrames: () => frames,
    fetchSnapshot: async () => {
      const response = { turnsAtRequestStart: frames }
      frames += arrivals[call] ?? 0
      call += 1
      return response
    },
    calls: () => call,
  }
}

test("请求期间没有新帧：直接采用，游标即请求时的帧数", async () => {
  const sim = simulate([0])
  const result = await takeStableSnapshot(sim)
  assert.deepEqual(result, { ok: true, fromFrames: 10, response: { turnsAtRequestStart: 10 }, attempts: 1 })
})

test("请求期间到达新帧：不采用这次，重试后帧数稳定才采用", async () => {
  const sim = simulate([2, 0])
  const result = await takeStableSnapshot(sim)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 2)
  // 游标与内容对应同一时刻：重试那次请求开始时是 12 帧，返回后仍是 12 帧
  assert.equal(result.fromFrames, 12)
  assert.deepEqual(result.response, { turnsAtRequestStart: 12 })
})

test("一直有帧在途：用完重试次数后丢弃，并记下每次的前后帧数", async () => {
  const sim = simulate([1, 3, 2])
  const result = await takeStableSnapshot({ ...sim, maxAttempts: 3 })
  assert.deepEqual(result, {
    ok: false,
    attempts: 3,
    spans: [
      [10, 11],
      [11, 14],
      [14, 16],
    ],
  })
  assert.equal(sim.calls(), 3)
})
