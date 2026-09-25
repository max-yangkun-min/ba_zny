import type { SessionContextStats } from "@blade-hq/agent-client/internal"

export type TokenPressureLevel = "normal" | "warn" | "critical"

export interface TokenPressure {
  ratio: number
  level: TokenPressureLevel
}

const NO_PRESSURE: TokenPressure = { ratio: 0, level: "normal" }

function clampRatio(value: number) {
  return Math.min(1, Math.max(0, value))
}

function resolveLevel(ratio: number, compactionRatio: number): TokenPressureLevel {
  if (compactionRatio <= 0) return "normal"
  if (ratio >= compactionRatio) return "critical"
  if (ratio >= Math.max(0, compactionRatio - 0.1)) return "warn"
  return "normal"
}

/** 上下文用量占窗口的比例与压力档位（接近自动整理阈值时提醒）。 */
export function tokenPressureOf(stats: SessionContextStats | undefined | null): TokenPressure {
  if (!stats) return NO_PRESSURE
  const ratio = stats.context_window > 0 ? clampRatio(stats.tokens_used / stats.context_window) : 0
  return { ratio, level: resolveLevel(ratio, stats.compaction_ratio ?? 0) }
}
