import { useMemo } from "react"
import type { TurnProjection } from "../schemas/projection"
import { useChatStore } from "../stores/chat-store"

export type TokenPressureLevel = "low" | "medium" | "high" | "unknown"

export interface TokenPressure {
  inputTokens: number | null
  outputTokens: number | null
  usedTokens: number
  totalWindow: number | null
  percentage: number | null
  level: TokenPressureLevel
}

const EMPTY_TURNS: TurnProjection[] = []

function toFiniteNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value
  }

  if (typeof value === "string") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }

  return null
}

function getLevel(percentage: number): TokenPressureLevel {
  if (percentage > 80) {
    return "high"
  }

  if (percentage >= 50) {
    return "medium"
  }

  return "low"
}

export function useTokenPressure(sessionId: string) {
  const turns = useChatStore((state) => state.turns[sessionId] ?? EMPTY_TURNS)

  return useMemo<TokenPressure | null>(() => {
    if (turns.length === 0) {
      return null
    }

    const orderedTurns = [...turns].reverse()
    const latestRootAssistantWithUsage = orderedTurns.find(
      (turn) => turn.loop_id === "root" && turn.role === "assistant" && turn.usage,
    )
    const latestRootAssistant = orderedTurns.find(
      (turn) => turn.loop_id === "root" && turn.role === "assistant",
    )
    const latestTurn = orderedTurns[0]
    const sourceTurn =
      latestRootAssistantWithUsage ?? latestRootAssistant ?? latestTurn

    const usage = sourceTurn?.usage ?? null
    const inputTokens =
      toFiniteNumber(usage?.prompt_tokens) ?? toFiniteNumber(usage?.input_tokens)
    const outputTokens =
      toFiniteNumber(usage?.completion_tokens) ?? toFiniteNumber(usage?.output_tokens)
    const explicitTotal = toFiniteNumber(usage?.total_tokens)
    const usedTokens = Math.max(
      0,
      explicitTotal ?? (inputTokens ?? 0) + (outputTokens ?? 0),
    )

    const totalWindow =
      typeof sourceTurn?.context_window === "number" && sourceTurn.context_window > 0
        ? sourceTurn.context_window
        : null

    if (totalWindow == null) {
      return {
        inputTokens,
        outputTokens,
        usedTokens,
        totalWindow: null,
        percentage: null,
        level: "unknown",
      }
    }

    const rawPercentage = (usedTokens / totalWindow) * 100
    const percentage = Math.min(100, Math.max(0, rawPercentage))

    return {
      inputTokens,
      outputTokens,
      usedTokens,
      totalWindow,
      percentage,
      level: getLevel(percentage),
    }
  }, [turns])
}
