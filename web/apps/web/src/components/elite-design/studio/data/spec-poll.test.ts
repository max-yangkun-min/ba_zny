import { describe, expect, it } from "vitest"
import {
  INITIAL_SPEC_POLL_STATE,
  nextSpecPollStep,
  type SpecPollState,
} from "./spec-poll"

const STOP = 3
const step = (
  s: SpecPollState,
  json: string | null,
  spannedStreaming = false,
) => nextSpecPollStep(s, { json, spannedStreaming }, STOP)

describe("nextSpecPollStep", () => {
  it("首次拿到 spec 就渲染，且不退避", () => {
    const r = step(INITIAL_SPEC_POLL_STATE, "A")
    expect(r.render).toBe(true)
    expect(r.settled).toBe(false)
    expect(r.state).toEqual({ lastJson: "A", hasLoaded: true, stableCount: 0 })
  })

  it("非流式下连续 N 次同一版才退避到心跳，退避前不重复渲染", () => {
    let s = step(INITIAL_SPEC_POLL_STATE, "A").state // 渲染，count=0
    let settles = 0
    let renders = 0
    for (let i = 0; i < 3; i++) {
      const r = step(s, "A")
      s = r.state
      if (r.render) renders++
      if (r.settled) settles++
    }
    expect(renders).toBe(0) // 内容没变，不再 setSpec
    expect(s.stableCount).toBe(3)
    expect(settles).toBe(1) // 第 3 次一致时退避
  })

  it("内容变化会重置稳定计数并重新渲染", () => {
    let s = step(INITIAL_SPEC_POLL_STATE, "A").state
    s = step(s, "A").state // count 1
    s = step(s, "A").state // count 2
    const r = step(s, "B") // 变了
    expect(r.render).toBe(true)
    expect(r.state.stableCount).toBe(0)
    expect(r.settled).toBe(false)
  })

  // Codex 发现 1：流式期间不能累计稳定确认，否则流式末尾一条陈旧样本立刻退避、停留旧版。
  it("流式期间（含跨边界）的一致样本不累计稳定，也不退避", () => {
    let s = step(INITIAL_SPEC_POLL_STATE, "A").state
    for (let i = 0; i < 5; i++) {
      const r = step(s, "A", true) // spannedStreaming
      s = r.state
      expect(r.settled).toBe(false)
      expect(s.stableCount).toBe(0)
    }
    // 流式结束后仍需从头连续 N 次一致才退避
    s = step(s, "A").state
    s = step(s, "A").state
    const r = step(s, "A")
    expect(r.settled).toBe(true)
  })

  // Codex 发现 2：加载成功后瞬时失败不能覆盖成功基线，否则下轮同一版会被当成变化，
  // 重建 spec 对象把正在播放的演示打回第 0 步。
  it("加载成功后瞬时失败：保留基线、不渲染、不退避；恢复同一版也不重复渲染", () => {
    const loaded = step(INITIAL_SPEC_POLL_STATE, "A").state
    const failed = step(loaded, null) // 瞬时失败
    expect(failed.render).toBe(false)
    expect(failed.settled).toBe(false)
    expect(failed.state.lastJson).toBe("A") // 基线未被覆盖
    expect(failed.state.hasLoaded).toBe(true)
    expect(failed.state.stableCount).toBe(0)
    const recovered = step(failed.state, "A") // 恢复到同一版
    expect(recovered.render).toBe(false) // 不当成变化，不打断演示
  })

  // 从没成功产出过 spec 的失败会话，用连续拿不到兜底退避到心跳。
  it("从未产出 spec 的会话：连续 N 次为空后退避", () => {
    let s = INITIAL_SPEC_POLL_STATE
    let settles = 0
    for (let i = 0; i < 3; i++) {
      const r = step(s, null)
      s = r.state
      if (r.settled) settles++
    }
    expect(settles).toBe(1)
  })
})
