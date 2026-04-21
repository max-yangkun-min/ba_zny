import type { ChatMessage } from "../schemas/message"

/**
 * 每个 step 在消息流中的一段连续范围（R5 whatif 重跑的边界单位）。
 *
 * `[startIndex, endIndex)` 包含所有属于这个 step 的消息。
 * - 中间段：endIndex == 下一段的 startIndex（把本段 assistant 总结纳入本段）
 * - 末段：endIndex 停在最后一条显式 tag 该 step 的消息之后，避免把跑完 skill
 *   后的闲聊尾段误当成 step 的一部分
 *
 * 同一 stepNumber 可以在 stepRanges 里出现多次（每次 what-if 重跑后 step3/4
 * 会产生新一段），每次出现都是独立 range。
 */
export interface StepMessageRange {
  stepNumber: number
  startIndex: number
  endIndex: number
}

/**
 * 从 stepRanges 里按 step 归属筛选出需作废（whatif）的消息 id。
 *
 * 输入 `fromStep = min(quotes.map(q => q.step_number))`，返回 stepNumber >=
 * fromStep 的每段 range 内所有 message.entry_id，按 range.startIndex 升序。
 * 重复 id 自动去重。
 *
 * 纯函数，便于放在 core 供 apps/web 的 hook 共用并独立单测。
 */
export function deriveDeprecateEntryIds(
  stepRanges: StepMessageRange[],
  messages: ChatMessage[],
  fromStep: number,
): string[] {
  if (stepRanges.length === 0) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const range of stepRanges) {
    if (range.stepNumber < fromStep) continue
    const end = Math.min(range.endIndex, messages.length)
    for (let j = range.startIndex; j < end; j++) {
      const msg = messages[j]
      if (!msg?.entry_id) continue
      if (seen.has(msg.entry_id)) continue
      seen.add(msg.entry_id)
      ids.push(msg.entry_id)
    }
  }
  return ids
}
