import { queryOptions } from "@tanstack/react-query"
import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"

export type SolutionInfo = {
  solution_id?: string
  solution_name?: string
  solution_version?: string
  solution_test_session_id?: string | null
}

export function solutionInfoQueryOptions(sessionId: string) {
  return queryOptions({
    queryKey: queryKeys.sessions.solutionInfo(sessionId),
    queryFn: () =>
      apiFetch<SolutionInfo | null>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-info`,
      ),
  })
}
