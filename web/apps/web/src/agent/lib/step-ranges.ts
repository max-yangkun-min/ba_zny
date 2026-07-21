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

// Strategy 1: file-path pattern — matches step1_xxx/, step2/ etc.
const STEP_PATH_PATTERN = /step(\d+)[_/]/g

/** Extract a unique step number from text; null if 0 or multiple distinct matches. */
function extractStepNumber(text: string): number | null {
  const nums = new Set<number>()
  for (const m of text.matchAll(STEP_PATH_PATTERN)) {
    nums.add(Number.parseInt(m[1], 10))
  }
  return nums.size === 1 ? nums.values().next().value! : null
}

function isRunSkillToolResult(text: string): boolean {
  return text.includes('"tool_name"') && text.includes('"skill_id"')
}

function collectFragments(msg: ChatMessage): string[] {
  const fragments: string[] = []
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      if (tc.arguments) fragments.push(tc.arguments)
      if (typeof tc.result === "string") fragments.push(tc.result)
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
 * 把"tool_name → step_number"的映射建立起来。两条来源：
 * 1. ListSkillTools 结果里 `tools[].description` 含 "步骤N"
 * 2. RunSkillTool 结果按出现顺序填补剩余未映射 step
 */
function buildToolStepMap(
  messages: ChatMessage[],
  sortedStepNumbers: number[],
): Map<string, number> {
  const map = new Map<string, number>()
  const stepPattern = /步骤\s*(\d+)/

  for (const msg of messages) {
    for (const frag of collectFragments(msg)) {
      if (!frag.includes('"tools"')) continue
      try {
        const parsed = JSON.parse(frag)
        if (!Array.isArray(parsed.tools)) continue
        for (const tool of parsed.tools) {
          const m = tool.description?.match(stepPattern)
          if (m && tool.name) map.set(tool.name, Number.parseInt(m[1], 10))
        }
      } catch {
        // not valid JSON, skip
      }
    }
  }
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
// snapshot 会顺带含 stepN_xxx/ 路径，会被 STEP_PATH_PATTERN 扫中误 tag；而它本身
// 是"从 step N 开始重跑"的新段起点，应该落在卡片之间的 gap section，不归属任何 step。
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

function findStepInMessage(
  msg: ChatMessage,
  toolStepMap: Map<string, number>,
): number | null {
  if (isWhatIfUserMessage(msg)) return null
  const fragments = collectFragments(msg)
  for (const frag of fragments) {
    const n = extractStepNumber(frag)
    if (n != null) return n
  }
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

/**
 * 把消息流切成 step-aligned 的 ranges 数组（纯函数）。
 *
 * 传 `steps` 只是为了拿 stepNumber 白名单，所以参数接受任何带 `stepNumber` 字段
 * 的对象，避免引入 apps/web 的 StepInfo 依赖。
 *
 * 算法概述：
 * 1. 每条消息过 `findStepInMessage`，得到 perMessageStep[]
 * 2. 顺序扫，遇到 step transition 时开新段；往前吃紧邻的 Q&A（user/assistant），
 *    遇到 what-if 重跑 user 消息立即停（它是边界）
 * 3. 末段 endIndex 停在最后一条 tag 该 step 的消息之后（避免吞下尾部闲聊）
 */
export function buildStepRanges(
  messages: ChatMessage[],
  steps: ReadonlyArray<{ stepNumber: number }>,
): StepMessageRange[] {
  if (steps.length === 0) return []

  const sortedStepNumbers = steps.map((s) => s.stepNumber).sort((a, b) => a - b)
  const stepNumbers = new Set(sortedStepNumbers)

  const toolStepMap = buildToolStepMap(messages, sortedStepNumbers)
  const perMessageStep: (number | null)[] = messages.map((m) =>
    findStepInMessage(m, toolStepMap),
  )

  const ranges: Omit<StepMessageRange, "endIndex">[] = []
  let prevStep: number | null = null

  for (let i = 0; i < messages.length; i++) {
    const stepNum = perMessageStep[i]
    // what-if user 气泡清空 prevStep：它是"从 step N 开始重跑"的边界，之后
    // 即便 stepNum === 之前的 step 也必须开新段（rerun 的同步新 step1 不能
    // 和 rerun 前的旧 step1 合并成一段）。
    if (stepNum == null) {
      if (isWhatIfUserMessage(messages[i])) prevStep = null
      continue
    }
    if (!stepNumbers.has(stepNum)) continue
    if (stepNum === prevStep) continue
    prevStep = stepNum

    const prevBound = ranges.length > 0 ? ranges[ranges.length - 1].startIndex + 1 : 0
    let start = i
    let foundUser = false
    for (let j = i - 1; j >= prevBound; j--) {
      const msg = messages[j]
      const msgStep = perMessageStep[j]
      if (msgStep != null && msgStep !== stepNum) break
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

  const result: StepMessageRange[] = []
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    // 上界：中间段是下一段 startIndex，末段是 messages.length。
    const upper = i + 1 < ranges.length ? ranges[i + 1].startIndex : messages.length
    // 从上界往回找最后一条 tag 该 step 的消息；把 [r.startIndex, lastTagged+1)
    // 作为本段。这样中间段的尾巴（例如紧邻下一段的 what-if user boundary 消息
    // 或非本 step 的闲聊）就不会被吞进来。
    let lastTagged = r.startIndex
    for (let j = upper - 1; j >= r.startIndex; j--) {
      if (perMessageStep[j] === r.stepNumber) {
        lastTagged = j
        break
      }
    }
    result.push({ stepNumber: r.stepNumber, startIndex: r.startIndex, endIndex: lastTagged + 1 })
  }
  return result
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
