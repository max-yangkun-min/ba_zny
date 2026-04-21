import type { ChatMessage } from "@agent/core"
import type { StepMessageRange } from "./use-message-step-map"

/**
 * 从 stepRanges 按"step 区间"精确筛选 step >= fromStep 的消息 entry_id。
 *
 * 设计意图（见 design.md §4.7 + reviewer note fix）：
 * - 按时间尾段一刀切（从最小 matching startIndex 切到末尾）会误伤：
 *   - 两次 what-if 之间的闲聊/补充追问
 *   - 跑完 skill 后的总结性对话
 * - 这里按 stepRanges 的"每段区间"收集：对于 stepNumber >= fromStep 的每段
 *   range，收集 `[range.startIndex, 下一段 range.startIndex)` 区间内所有消息。
 *   不属于任何 range 的消息保留。
 *
 * 多次 what-if 场景：若同一 stepNumber 在 stepRanges 里出现多次（第二次 what-if
 * 后新的 step 消息又出现），两次段都会被收集——这正是我们想要的，因为它们都
 * 承载旧方案的数据，新一轮重跑都应该作废它们。
 */
export function deriveDeprecateEntryIds(
  stepRanges: StepMessageRange[],
  messages: ChatMessage[],
  fromStep: number,
): string[] {
  if (stepRanges.length === 0) return []
  const sorted = [...stepRanges].sort((a, b) => a.startIndex - b.startIndex)
  const ids: string[] = []
  for (let i = 0; i < sorted.length; i++) {
    const range = sorted[i]
    if (range.stepNumber < fromStep) continue
    const nextStart = sorted[i + 1]?.startIndex ?? messages.length
    for (let j = range.startIndex; j < nextStart; j++) {
      const msg = messages[j]
      if (msg?.entry_id) ids.push(msg.entry_id)
    }
  }
  return ids
}
