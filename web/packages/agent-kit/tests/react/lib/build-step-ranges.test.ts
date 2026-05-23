import { describe, expect, it } from "vitest"
import type { ChatMessage } from "../../../src/react/lib/../schemas/message"
import { buildStepRanges } from "../../../src/react/lib/./step-ranges"

type Msg = Partial<ChatMessage> & Pick<ChatMessage, "role" | "content">

function m(role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): Msg {
  return { role, content, ...extra }
}

function cast(msgs: Msg[]): ChatMessage[] {
  return msgs as unknown as ChatMessage[]
}

const steps12345 = [1, 2, 3, 4, 5].map((n) => ({ stepNumber: n }))

describe("buildStepRanges", () => {
  it("returns [] when no steps declared", () => {
    expect(buildStepRanges(cast([m("user", "step1_x/foo.md")]), [])).toEqual([])
  })

  it("single step by file-path pattern covers the preceding user turn", () => {
    // Backward-walk should pull in the user question right before the tagged assistant.
    const msgs = cast([
      m("user", "帮我分析态势"),
      m("assistant", "查看 step1_situation/output.md"),
    ])
    const ranges = buildStepRanges(msgs, [{ stepNumber: 1 }])
    expect(ranges).toEqual([{ stepNumber: 1, startIndex: 0, endIndex: 2 }])
  })

  it("consecutive same-step messages stay in one range (no new segment)", () => {
    const msgs = cast([
      m("user", "go"),
      m("assistant", "step1_a/x"),
      m("assistant", "step1_b/y"),
      m("assistant", "step1_c/z"),
    ])
    const ranges = buildStepRanges(msgs, [{ stepNumber: 1 }])
    expect(ranges).toHaveLength(1)
    expect(ranges[0]).toEqual({ stepNumber: 1, startIndex: 0, endIndex: 4 })
  })

  it("step transition opens a new range", () => {
    const msgs = cast([
      m("user", "go"),
      m("assistant", "step1_a/x"),
      m("assistant", "step2_b/y"),
      m("assistant", "step2_c/z"),
    ])
    const ranges = buildStepRanges(msgs, [
      { stepNumber: 1 },
      { stepNumber: 2 },
    ])
    expect(ranges).toEqual([
      { stepNumber: 1, startIndex: 0, endIndex: 2 },
      { stepNumber: 2, startIndex: 2, endIndex: 4 },
    ])
  })

  it("last range endIndex stops at last tagged message (trailing chat excluded)", () => {
    const msgs = cast([
      m("user", "go"),
      m("assistant", "step1_x/out"),
      m("user", "顺便解释一下"),
      m("assistant", "好的"),
    ])
    const ranges = buildStepRanges(msgs, [{ stepNumber: 1 }])
    expect(ranges).toHaveLength(1)
    // [0, 2) — 末尾两条闲聊不算 step1
    expect(ranges[0]).toEqual({ stepNumber: 1, startIndex: 0, endIndex: 2 })
  })

  it("what-if user message is NOT tagged and NOT absorbed into next step range", () => {
    // 模拟 what-if 重跑：step1 跑完之后用户发了 whatif prompt，再跑 step1
    // 的新版本。whatif 气泡（index=2）必须落在 ranges 之外的 gap 里，不能
    // 被 index=3 的 step1 range 回扫吞掉。
    const whatifText = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step1 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤1 · 卡片]",
      "# 步骤1 摘要",
      "看 step1_situation/output.md",
      "",
      "[用户输入]",
      "改一下假设",
    ].join("\n")
    const msgs = cast([
      m("user", "开始"),
      m("assistant", "step1_a/x"),
      m("user", whatifText),
      m("assistant", "step1_b/y"),
    ])
    const ranges = buildStepRanges(msgs, [{ stepNumber: 1 }])
    expect(ranges).toHaveLength(2)
    expect(ranges[0]).toEqual({ stepNumber: 1, startIndex: 0, endIndex: 2 })
    // 第二段 startIndex 必须是 3（不是 2）——如果回扫吃掉了 what-if user
    // 气泡，startIndex 就会退到 2，导致气泡被渲染进 step1 卡片中间。
    expect(ranges[1]).toEqual({ stepNumber: 1, startIndex: 3, endIndex: 4 })
  })

  it("same step appearing twice (what-if rerun) produces two independent ranges", () => {
    const whatifText =
      "以下消息和 step 产物标记为 deprecated_by_rerun，" +
      "请基于最新用户假设从 step3 开始完整重新推演，不要复用旧结论。\n" +
      "\n[用户输入]\n换个方案"
    const msgs = cast([
      m("user", "go"),
      m("assistant", "step3_old/x"),
      m("assistant", "step4_old/y"),
      m("user", whatifText),
      m("assistant", "step3_new/a"),
      m("assistant", "step4_new/b"),
    ])
    const ranges = buildStepRanges(msgs, [{ stepNumber: 3 }, { stepNumber: 4 }])
    // 4 段：step3-old / step4-old / step3-new / step4-new
    expect(ranges).toHaveLength(4)
    expect(ranges.map((r) => r.stepNumber)).toEqual([3, 4, 3, 4])
    // what-if 气泡（index=3）不在任何 range 内
    for (const r of ranges) {
      expect(r.startIndex).not.toBe(3)
      expect(r.endIndex === 3 || r.startIndex >= 4 || r.endIndex <= 3).toBe(true)
    }
  })

  it("ambiguous multi-step mention yields null (message not tagged)", () => {
    // 同一条消息同时出现 step1_ 和 step2_ 会被 extractStepNumber 判为 ambiguous
    const msgs = cast([
      m("user", "对比 step1_a/ 和 step2_b/ 的差异"),
      m("assistant", "好的"),
    ])
    expect(buildStepRanges(msgs, steps12345)).toEqual([])
  })

  it("ignores step numbers that are not declared in steps", () => {
    const msgs = cast([
      m("user", "go"),
      m("assistant", "step9_wild/x"),
    ])
    // steps 只声明 1..5，所以 step9 的消息不算边界
    expect(buildStepRanges(msgs, steps12345)).toEqual([])
  })
})
