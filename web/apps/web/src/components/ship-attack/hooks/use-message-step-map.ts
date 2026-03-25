import type { ChatMessage } from "@agent/core"
import { useMemo } from "react"
import type { StepInfo } from "../store"

export interface StepMessageRange {
  stepNumber: number
  startIndex: number
}

const STEP_PATTERN = /step(\d+)[_\/]/

function extractStepNumber(text: string): number | null {
  const m = text.match(STEP_PATTERN)
  return m ? Number.parseInt(m[1], 10) : null
}

function findStepInMessage(msg: ChatMessage): number | null {
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      const fromArgs = extractStepNumber(tc.arguments ?? "")
      if (fromArgs != null) return fromArgs
      const fromResult = extractStepNumber(tc.result ?? "")
      if (fromResult != null) return fromResult
    }
  }

  const content = msg.content
  if (typeof content === "string") {
    return extractStepNumber(content)
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "text") {
        const n = extractStepNumber(part.text)
        if (n != null) return n
      }
    }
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
