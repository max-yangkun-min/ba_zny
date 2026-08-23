import { useMemo } from "react"
import { useContextStats } from "./use-context-stats"

export type TokenPressureLevel = "normal" | "warn" | "critical"

export interface TokenPressure {
  ratio: number
  level: TokenPressureLevel
}

function clampRatio(value: number) {
  return Math.min(1, Math.max(0, value))
}

function resolveLevel(ratio: number, compactionRatio: number): TokenPressureLevel {
  if (compactionRatio <= 0) {
    return "normal"
  }
  if (ratio >= compactionRatio) {
    return "critical"
  }
  if (ratio >= Math.max(0, compactionRatio - 0.1)) {
    return "warn"
  }
  return "normal"
}

export function useTokenPressure(sessionId: string | null | undefined): TokenPressure {
  const { data, loading, error } = useContextStats(sessionId)
  const tokensUsed = data?.tokens_used ?? 0
  const contextWindow = data?.context_window ?? 0
  const compactionRatio = data?.compaction_ratio ?? 0

  return useMemo(() => {
    if (loading || error || !data) {
      return { ratio: 0, level: "normal" as const }
    }
    const ratio =
      contextWindow > 0 ? clampRatio(tokensUsed / contextWindow) : 0
    return {
      ratio,
      level: resolveLevel(ratio, compactionRatio),
    }
  }, [compactionRatio, contextWindow, data, error, loading, tokensUsed])
}
