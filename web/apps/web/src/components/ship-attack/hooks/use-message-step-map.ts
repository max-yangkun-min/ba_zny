import type { ChatMessage } from "@agent/core"
import { useMemo } from "react"
import type { StepInfo } from "../store"

export interface StepMessageRange {
  stepNumber: number
  startIndex: number
}

const STEP_PATTERN = /step(\d+)[_\/]/g

/**
 * Extract a unique step number from text.
 * Returns the step number only if exactly one distinct step is mentioned.
 * If multiple different steps are mentioned (e.g. a tool listing), returns null
 * to avoid mis-tagging overview/listing messages.
 */
function extractStepNumber(text: string): number | null {
  const matches = text.matchAll(STEP_PATTERN)
  const nums = new Set<number>()
  for (const m of matches) {
    nums.add(Number.parseInt(m[1], 10))
  }
  return nums.size === 1 ? nums.values().next().value! : null
}

function findStepInMessage(msg: ChatMessage): number | null {
  // Collect all text fragments from the message to check holistically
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
      if (part.type === "text") {
        fragments.push(part.text)
      }
    }
  }

  // Check each fragment individually — return the first fragment
  // that references exactly one step
  for (const frag of fragments) {
    const n = extractStepNumber(frag)
    if (n != null) return n
  }

  return null
}

export function useMessageStepMap(messages: ChatMessage[], steps: StepInfo[]): StepMessageRange[] {
  return useMemo(() => {
    if (steps.length === 0) return []

    const stepNumbers = new Set(steps.map((s) => s.stepNumber))
    const ranges: StepMessageRange[] = []
    const seen = new Set<number>()

    for (let i = 0; i < messages.length; i++) {
      const stepNum = findStepInMessage(messages[i])
      if (stepNum != null && stepNumbers.has(stepNum) && !seen.has(stepNum)) {
        seen.add(stepNum)
        // Walk backwards to include the preceding Q&A turn (question + user answer)
        // that logically belongs to this step but doesn't contain the step pattern.
        const prevBound = ranges.length > 0 ? ranges[ranges.length - 1].startIndex + 1 : 0
        let start = i
        let foundUser = false
        for (let j = i - 1; j >= prevBound; j--) {
          const msg = messages[j]
          // Stop if this message explicitly belongs to a different step
          const msgStep = findStepInMessage(msg)
          if (msgStep != null && msgStep !== stepNum) break
          if (msg.role === "user") {
            start = j
            foundUser = true
            continue
          }
          // Only include the preceding assistant question if a user reply was found,
          // otherwise this assistant message belongs to the previous step.
          if (msg.role === "assistant" && foundUser) {
            start = j
            break
          }
          break
        }
        ranges.push({ stepNumber: stepNum, startIndex: start })
      }
    }

    ranges.sort((a, b) => a.startIndex - b.startIndex)
    return ranges
  }, [messages, steps])
}
