import { buildStepRanges, type ChatMessage, type StepMessageRange } from "@blade-hq/agent-kit/react"
import { useMemo } from "react"
import type { StepInfo } from "../store"

export type { StepMessageRange }

/**
 * useMemo 封装 `buildStepRanges`（纯算法在 `@blade-hq/agent-kit/lib/step-ranges`，便于单测）。
 */
export function useMessageStepMap(messages: ChatMessage[], steps: StepInfo[]): StepMessageRange[] {
  return useMemo(() => buildStepRanges(messages, steps), [messages, steps])
}
