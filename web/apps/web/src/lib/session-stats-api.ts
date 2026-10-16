
import { apiFetch } from "../agent/api/client"

export interface SessionStatsMetric {
  value: number | null
  sample_count: number
  total?: number
}

export interface SessionStatsGroup {
  model_requests: SessionStatsMetric & {
    success: number
    error: number
    cancelled: number
    running: number
  }
  model_duration_ms: SessionStatsMetric
  ttft_ms: SessionStatsMetric
  first_token_delivery_ms: SessionStatsMetric
  tool_duration_ms: SessionStatsMetric
  compaction_duration_ms: SessionStatsMetric
  decode_tokens_per_second: SessionStatsMetric
  prompt_tokens: SessionStatsMetric
  completion_tokens: SessionStatsMetric
  total_tokens: SessionStatsMetric & { partial_total: number; complete: boolean }
  cache_hit_ratio: SessionStatsMetric
  chat_turn_duration_ms: SessionStatsMetric
  subagent_run_duration_ms: SessionStatsMetric
  subagent_run_count: number
}

export interface SessionStats {
  branch_tip: string | null
  as_of: string
  main: SessionStatsGroup
  subagents: SessionStatsGroup
  total: SessionStatsGroup
}

export function getSessionStats(
  sessionId: string,
  init?: RequestInit,
): Promise<SessionStats> {
  return apiFetch<SessionStats>(
    `/api/sessions/${encodeURIComponent(sessionId)}/stats`,
    init,
  )
}
