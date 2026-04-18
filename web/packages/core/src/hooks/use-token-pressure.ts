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
  const { data } = useContextStats(sessionId)

  return useMemo(() => {
    const ratio =
      data.context_window > 0 ? clampRatio(data.tokens_used / data.context_window) : 0
    return {
      ratio,
      level: resolveLevel(ratio, data.compaction_ratio),
    }
  }, [data.compaction_ratio, data.context_window, data.tokens_used])
}
