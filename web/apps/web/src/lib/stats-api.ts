import { apiFetch } from "@blade-hq/agent-kit/react"

export interface CacheTimeBucket {
  time: string
  total_requests: number
  total_prompt_tokens: number
  total_completion_tokens: number
  total_cached_tokens: number
  cache_hit_rate: number | null
}

export interface CacheSummary {
  total_requests: number
  total_prompt_tokens: number
  total_completion_tokens: number
  total_cached_tokens: number
  cache_hit_rate: number | null
}

export interface CacheStatsResponse {
  timeseries: CacheTimeBucket[]
  summary: CacheSummary
}

export async function fetchCacheStats(params: {
  start?: string
  end?: string
  interval?: "5m" | "1h" | "1d"
  source?: "ui" | "sdk" | "all"
}): Promise<CacheStatsResponse> {
  const query = new URLSearchParams()
  if (params.start) query.set("start", params.start)
  if (params.end) query.set("end", params.end)
  if (params.interval) query.set("interval", params.interval)
  if (params.source) query.set("source", params.source)
  const qs = query.toString()
  return apiFetch<CacheStatsResponse>(`/api/stats/cache${qs ? `?${qs}` : ""}`)
}
