/**
 * 开发者视图的全会话统计取数与类型。
 *
 * 这是内置 Web 的诊断能力，不进 SDK（#2581 I5）：类型定义在这里，不放到
 * `@blade-hq/agent-client`，哪怕它只是几个 interface。
 */

import { apiFetch } from "../agent/api/client"

/** 一个统计指标：value 为 null 表示缺少样本，sample_count 是它自己的分母。 */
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
  /** 累加口径：并行与嵌套可能重复覆盖同一段墙钟时间。 */
  model_duration_ms: SessionStatsMetric
  ttft_ms: SessionStatsMetric
  /** 首 token 投递延迟，与 provider TTFT 分开统计。 */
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
  // 走 apiFetch（BladeClient 的薄封装）：原生 fetch 只靠 cookie，token 用户会 403。
  return apiFetch<SessionStats>(
    `/api/sessions/${encodeURIComponent(sessionId)}/stats`,
    init,
  )
}
