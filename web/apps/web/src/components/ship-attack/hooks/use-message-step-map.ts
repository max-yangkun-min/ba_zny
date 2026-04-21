import type { ChatMessage, StepMessageRange } from "@agent/core"
import { useMemo } from "react"
import type { StepInfo } from "../store"

export type { StepMessageRange }

// Strategy 1: file-path pattern — matches step1_xxx/, step2/ etc.
const STEP_PATH_PATTERN = /step(\d+)[_\/]/g

/**
 * Extract a unique step number from text via file-path pattern.
 * Returns null if zero or multiple distinct steps are detected (ambiguous).
 */
function extractStepNumber(text: string): number | null {
  const nums = new Set<number>()
  for (const m of text.matchAll(STEP_PATH_PATTERN)) {
    nums.add(Number.parseInt(m[1], 10))
  }
  return nums.size === 1 ? nums.values().next().value! : null
}

/** Check if a message content looks like a RunSkillTool result */
function isRunSkillToolResult(text: string): boolean {
  return text.includes('"tool_name"') && text.includes('"skill_id"')
}

/** Collect all text fragments from a message (content + tool_calls arguments/results) */
function collectFragments(msg: ChatMessage): string[] {
  const fragments: string[] = []
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      if (tc.arguments) fragments.push(tc.arguments)
      if (tc.result) fragments.push(tc.result)
    }
  }
  const content = msg.content
  if (typeof content === "string") {
    fragments.push(content)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text") fragments.push(part.text)
    }
  }
  return fragments
}

/**
 * Build a mapping from tool_name → step number.
 *
 * Tries two sources:
 * 1. ListSkillTools results — JSON with `tools` array, each tool.description contains "步骤N"
 * 2. RunSkillTool results in sequential order — the Nth unique RunSkillTool call maps
 *    to the Nth step (sorted by step number). This works because skill tools are
 *    designed to be called in step order.
 */
function buildToolStepMap(messages: ChatMessage[], sortedStepNumbers: number[]): Map<string, number> {
  const map = new Map<string, number>()
  const stepPattern = /步骤\s*(\d+)/

  // Source 1: ListSkillTools results with tool descriptions
  for (const msg of messages) {
    for (const frag of collectFragments(msg)) {
      if (!frag.includes('"tools"')) continue
      try {
        const parsed = JSON.parse(frag)
        if (!Array.isArray(parsed.tools)) continue
        for (const tool of parsed.tools) {
          const m = tool.description?.match(stepPattern)
          if (m && tool.name) {
            map.set(tool.name, Number.parseInt(m[1], 10))
          }
        }
      } catch {
        // not valid JSON, skip
      }
    }
  }
  // Source 2: fill remaining steps by sequential RunSkillTool call order.
  // Each skill step has exactly one tool; skip steps already mapped by Source 1.
  const assignedSteps = new Set(map.values())
  const remainingSteps = sortedStepNumbers.filter((n) => !assignedSteps.has(n))
  let seqIndex = 0
  for (const msg of messages) {
    for (const frag of collectFragments(msg)) {
      if (!isRunSkillToolResult(frag)) continue
      const m = frag.match(/"tool_name":\s*"([^"]+)"/)
      if (!m || map.has(m[1])) continue
      if (seqIndex < remainingSteps.length) {
        map.set(m[1], remainingSteps[seqIndex])
        seqIndex++
      }
    }
  }
  return map
}

// what-if 重跑的用户消息 prompt 头，backend 在 _compose_whatif_prompt 里拼的固定串。
// 这条消息里的 snapshot 会顺带包含上游 stepN 的文件路径，会被 STEP_PATH_PATTERN 扫中
// 误 tag 到那个 step，从而在全屏/三栏分步视图里被吸进上一个 step 卡片的对话区中间。
// 它是"从 step N 开始重跑"的新段起点，不应归属任何既有 step — 返回 null 让它落在
// 卡片之间的 gap section 独立显示。
const WHATIF_HEADER_MARK = "deprecated_by_rerun，请基于最新用户假设从 step"

function isWhatIfUserMessage(msg: ChatMessage): boolean {
  if (msg.role !== "user") return false
  const content = msg.content
  if (typeof content === "string") return content.includes(WHATIF_HEADER_MARK)
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text" && part.text.includes(WHATIF_HEADER_MARK)) return true
    }
  }
  return false
}

function findStepInMessage(msg: ChatMessage, toolStepMap: Map<string, number>): number | null {
  if (isWhatIfUserMessage(msg)) return null
  const fragments = collectFragments(msg)

  // Strategy 1: file-path pattern (highest confidence)
  for (const frag of fragments) {
    const n = extractStepNumber(frag)
    if (n != null) return n
  }

  // Strategy 2: match tool_name from RunSkillTool results
  for (const frag of fragments) {
    if (!isRunSkillToolResult(frag)) continue
    const m = frag.match(/"tool_name":\s*"([^"]+)"/)
    if (m) {
      const step = toolStepMap.get(m[1])
      if (step != null) return step
    }
  }

  return null
}

export function useMessageStepMap(messages: ChatMessage[], steps: StepInfo[]): StepMessageRange[] {
  return useMemo(() => {
    if (steps.length === 0) return []

    const sortedStepNumbers = steps.map((s) => s.stepNumber).sort((a, b) => a - b)
    const stepNumbers = new Set(sortedStepNumbers)

    // Pre-pass: build tool_name → step_number mapping
    const toolStepMap = buildToolStepMap(messages, sortedStepNumbers)

    // Pre-pass: tag each message with its step (if any), so we can reuse the
    // result both for "first occurrence scan" and for "last tagged index" lookup.
    const perMessageStep: (number | null)[] = messages.map((m) =>
      findStepInMessage(m, toolStepMap),
    )

    // Build ranges by sequentially detecting "step transitions". We no longer
    // dedupe by stepNumber — the same step can legitimately appear multiple
    // times across what-if reruns ({3,10},{4,15},{3,25},{4,28} is valid).
    const ranges: Omit<StepMessageRange, "endIndex">[] = []
    let prevStep: number | null = null

    for (let i = 0; i < messages.length; i++) {
      const stepNum = perMessageStep[i]
      if (stepNum == null || !stepNumbers.has(stepNum)) continue
      // Only treat this message as a "new segment boundary" when the step
      // differs from the previous tagged message. Consecutive tags of the
      // same step stay in the current segment.
      if (stepNum === prevStep) continue
      prevStep = stepNum
      // Walk backwards to include the preceding Q&A turn (question + user answer)
      // that logically belongs to this step but doesn't contain the step pattern.
      const prevBound = ranges.length > 0 ? ranges[ranges.length - 1].startIndex + 1 : 0
      let start = i
      let foundUser = false
      for (let j = i - 1; j >= prevBound; j--) {
        const msg = messages[j]
        const msgStep = perMessageStep[j]
        if (msgStep != null && msgStep !== stepNum) break
        // what-if 重跑用户气泡是"从 step N 开始重跑"的边界消息，绝不能被吸进
        // 紧跟其后的 step N 对话区（那样在全屏卡片里它会变成卡片中间一条
        // 来历不明的 user 气泡）。遇到就停。
        if (msg.role === "user" && isWhatIfUserMessage(msg)) break
        if (msg.role === "user") {
          start = j
          foundUser = true
          continue
        }
        if (msg.role === "assistant" && foundUser) {
          start = j
          break
        }
        break
      }
      ranges.push({ stepNumber: stepNum, startIndex: start })
    }

    ranges.sort((a, b) => a.startIndex - b.startIndex)

    // Compute endIndex per range:
    // - intermediate: next range's startIndex (absorbs the trailing assistant
    //   summary of this step into this range, not the next)
    // - last: one past the last message still tagged as this stepNumber
    //   (prevents a trailing free-form chat tail from being folded in)
    const result: StepMessageRange[] = []
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]
      let end: number
      if (i + 1 < ranges.length) {
        end = ranges[i + 1].startIndex
      } else {
        let lastTagged = r.startIndex
        for (let j = messages.length - 1; j >= r.startIndex; j--) {
          if (perMessageStep[j] === r.stepNumber) {
            lastTagged = j
            break
          }
        }
        end = lastTagged + 1
      }
      result.push({ stepNumber: r.stepNumber, startIndex: r.startIndex, endIndex: end })
    }
    return result
  }, [messages, steps])
}
