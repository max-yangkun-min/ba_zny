import type { ChatMessage } from "../schemas/message"

export interface StepMessageRange {
  stepNumber: number
  startIndex: number
  endIndex: number
}

const STEP_PATH_PATTERN = /step(\d+)[_/]/g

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
    const upper = i + 1 < ranges.length ? ranges[i + 1].startIndex : messages.length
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
