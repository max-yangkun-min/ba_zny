import { apiFetch } from "@/agent/api/client"

export type ConsoleMetric = {
  estimated_turns?: number
  completed_turns: number
  artifact_files: number
  calls: number
  errors: number
  output_tokens: number
  usage_samples: number
  decode_tokens: number
  decode_duration_ms: number
  decode_samples: number
  tokens_per_second: number | null
}
export type ConsoleCard = {
  id?: string
  key: string
  number: string
  user_id?: string
  username?: string
  display_name?: string
  intent?: string
  reasoning_level?: string
  source?: string
  model?: string
  solution_id?: string
  run_state: string
  created_at: string
  updated_at: string
  elapsed_seconds: number
  metrics: ConsoleMetric
  resource_ids: string[]
  backfilling?: boolean
  incomplete: boolean
}
export type SandboxResource = {
  id: string
  state: string
  sampled_at: string
  cpu_cores: number | null
  memory_bytes: number | null
  memory_limit_known: boolean
  memory_limit_bytes: number | null
  read_bytes_s: number | null
  write_bytes_s: number | null
  stale: boolean
  sessions: number
}
export type ConsoleSnapshot = {
  node_id: string
  collection_started_at: string
  sampled_at: string
  business_watermark: string
  status: string
  items: ConsoleCard[]
  resources: Record<string, SandboxResource> | null
  backfilling_sessions?: number
  total: number
  live: number
  online_sandboxes: number
  totals: ConsoleMetric
  page: number
  page_size: number
}
export function fetchConsole(
  params: {
    admin: boolean
    mode: string
    node: string
    user: string
    state: string
    search: string
    page: number
    size: number
    presentation: boolean
  },
  signal?: AbortSignal,
) {
  const q = new URLSearchParams({
    node_id: params.node,
    run_state: params.state,
    q: params.search,
    presentation: String(params.presentation),
  })
  const cards = params.admin && params.mode === "cards"
  if (params.admin) q.set("target_user_id", params.user)
  if (cards) {
    q.set("page", String(params.page))
    q.set("page_size", String(params.size))
  } else {
    q.set("limit", String(params.size))
    q.set("offset", String((params.page - 1) * params.size))
  }
  return apiFetch<ConsoleSnapshot>(
    `/api/sessions/console${cards ? "/snapshot" : ""}?${q}`,
    { signal },
  )
}
export function fetchConsoleUsers(signal?: AbortSignal) {
  return apiFetch<{
    items: { id: string; username: string; display_name: string }[]
  }>("/api/sessions/console/users", { signal })
}

export type SandboxCard = {
  key: string
  id?: string
  user_id?: string
  username?: string
  display_name?: string
  persistent: boolean
  resource: SandboxResource
}
export type SandboxSnapshot = {
  node_id: string
  sampled_at: string
  status: string
  items: SandboxCard[]
  backfilling_sessions?: number
  total: number
  running: number
  sleeping: number
  other: number
  cpu_cores: number
  memory_bytes: number
  cpu_samples: number
  memory_samples: number
  page: number
  page_size: number
}
export function fetchSandboxes(
  params: {
    node: string
    user: string
    state: string
    search: string
    page: number
    size: number
    presentation: boolean
  },
  signal?: AbortSignal,
) {
  const q = new URLSearchParams({
    node_id: params.node,
    target_user_id: params.user,
    run_state: params.state,
    q: params.search,
    page: String(params.page),
    page_size: String(params.size),
    presentation: String(params.presentation),
  })
  return apiFetch<SandboxSnapshot>(`/api/sessions/console/sandboxes?${q}`, {
    signal,
  })
}
