import { describe, expect, it } from "vitest"
import type { ChatMessage } from "../../../src/react/lib/../schemas/message"
import { deriveDeprecateEntryIds, type StepMessageRange } from "../../../src/react/lib/./step-ranges"

function mkMessages(count: number): ChatMessage[] {
  // Minimal ChatMessage shape for algorithmic tests; runtime cast keeps us
  // from having to import the full schema surface.
  return Array.from({ length: count }, (_, i) => ({
    entry_id: `e${i}`,
    role: "user",
    content: "",
  })) as unknown as ChatMessage[]
}

describe("deriveDeprecateEntryIds", () => {
  it("basic segment coverage with explicit endIndex", () => {
    // {step=3, [10,15)}, {step=4, [15,20)}, 20 messages total
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 10, endIndex: 15 },
      { stepNumber: 4, startIndex: 15, endIndex: 20 },
    ]
    const msgs = mkMessages(20)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    expect(ids).toEqual(msgs.slice(10, 20).map((m) => m.entry_id))
  })

  it("partial deprecation leaves earlier step segments untouched", () => {
    const ranges: StepMessageRange[] = [
      { stepNumber: 1, startIndex: 0, endIndex: 5 },
      { stepNumber: 2, startIndex: 5, endIndex: 10 },
      { stepNumber: 3, startIndex: 10, endIndex: 15 },
      { stepNumber: 4, startIndex: 15, endIndex: 20 },
    ]
    const msgs = mkMessages(20)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    expect(ids).toEqual(msgs.slice(10, 20).map((m) => m.entry_id))
    // Explicitly: step 1/2 ids are NOT in the result
    for (let i = 0; i < 10; i++) expect(ids).not.toContain(`e${i}`)
  })

  it("returns empty when fromStep exceeds all range stepNumbers", () => {
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 10, endIndex: 15 },
      { stepNumber: 4, startIndex: 15, endIndex: 20 },
    ]
    expect(deriveDeprecateEntryIds(ranges, mkMessages(20), 5)).toEqual([])
  })

  it("regression: trailing chat tail after last step is not swept up", () => {
    // 30 messages; last step (4) precisely ends at endIndex=20. Messages 20..29
    // are post-run chat (not tagged) and must not end up in deprecated ids.
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 10, endIndex: 15 },
      { stepNumber: 4, startIndex: 15, endIndex: 20 },
    ]
    const msgs = mkMessages(30)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    expect(ids).toHaveLength(10)
    for (let i = 20; i < 30; i++) expect(ids).not.toContain(`e${i}`)
  })

  it("multiple what-if passes: collects both occurrences of same step", () => {
    // After a second what-if rerun, step 3/4 reappear as fresh segments.
    // Both segments must land in the deprecated set for the third rerun.
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 10, endIndex: 15 },
      { stepNumber: 4, startIndex: 15, endIndex: 20 },
      { stepNumber: 3, startIndex: 25, endIndex: 28 },
      { stepNumber: 4, startIndex: 28, endIndex: 32 },
    ]
    const msgs = mkMessages(40)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    // 10..19 + 25..31 = 10 + 7 = 17 ids
    expect(ids).toHaveLength(17)
    // Both step-3 segments are represented
    expect(ids).toContain("e10")
    expect(ids).toContain("e25")
    // The "between-whatif" gap (messages 20..24) is NOT included
    for (let i = 20; i < 25; i++) expect(ids).not.toContain(`e${i}`)
    // Trailing chat (32..39) not swept
    for (let i = 32; i < 40; i++) expect(ids).not.toContain(`e${i}`)
  })

  it("empty ranges yields empty result", () => {
    expect(deriveDeprecateEntryIds([], mkMessages(10), 3)).toEqual([])
  })

  it("endIndex is clamped to messages.length if stale", () => {
    // Defensive: if a range's endIndex ever exceeds messages.length (e.g. a
    // message was removed between compute and deprecate), we shouldn't crash.
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 2, endIndex: 100 },
    ]
    const msgs = mkMessages(5)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    expect(ids).toEqual(["e2", "e3", "e4"])
  })

  it("deduplicates ids that fall into multiple overlapping ranges", () => {
    const ranges: StepMessageRange[] = [
      { stepNumber: 3, startIndex: 5, endIndex: 10 },
      { stepNumber: 4, startIndex: 8, endIndex: 12 },
    ]
    const msgs = mkMessages(15)
    const ids = deriveDeprecateEntryIds(ranges, msgs, 3)
    // Expected: 5..11 with 8/9 appearing only once
    expect(ids).toEqual(["e5", "e6", "e7", "e8", "e9", "e10", "e11"])
  })
})
