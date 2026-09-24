import { queryOptions } from "@tanstack/react-query"
import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"

/** `GET /api/sessions/:id/solution-info`：方案编辑会话里 solution.yaml 的基本信息与测试会话。 */
export type SolutionInfo = {
  solution_id?: string
  solution_name?: string
  solution_version?: string
  solution_test_session_id?: string | null
}

/** 方案编辑器里读 solution-info 的地方共用这一份：同一个 key、同一种解析。 */
export function solutionInfoQueryOptions(sessionId: string) {
  return queryOptions({
    queryKey: queryKeys.sessions.solutionInfo(sessionId),
    queryFn: () =>
      apiFetch<SolutionInfo | null>(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-info`,
      ),
  })
}
