import { buildStepRanges, type ChatMessage, type StepMessageRange } from "@agent/core"
import { useMemo } from "react"
import type { StepInfo } from "../store"

export type { StepMessageRange }

/**
 * useMemo 封装 `buildStepRanges`（纯算法在 `@agent/core/lib/step-ranges`，便于单测）。
 */
export function useMessageStepMap(messages: ChatMessage[], steps: StepInfo[]): StepMessageRange[] {
  return useMemo(() => buildStepRanges(messages, steps), [messages, steps])
}
