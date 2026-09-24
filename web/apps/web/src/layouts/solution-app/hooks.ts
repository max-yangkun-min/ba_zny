import { apiFetchText } from "@/agent"
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import { queryKeys } from "@/lib/query-keys"
import type { SolutionAppState } from "@/agent"

const STATE_FILE_PATH = ".ui/state.json"

/** 会话工作区里的 `.ui/state.json`（Solution 应用的流水线与指标）；读不到或解析失败时为 null。 */
export function solutionAppStateQueryOptions(sessionId: string | null) {
  return queryOptions({
    queryKey: queryKeys.solutionApps.state(sessionId),
    queryFn: async () => {
      try {
        const text = await apiFetchText(
          `/api/sessions/${sessionId}/files/${encodeURIComponent(STATE_FILE_PATH)}`,
        )
        return JSON.parse(text) as SolutionAppState
      } catch {
        return null
      }
    },
  })
}

export function useSolutionAppState(sessionId: string | null): SolutionAppState | null {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!sessionId) return
    function handleFilesChanged(event: Event) {
      const detail = (event as CustomEvent<{ sessionId: string; filePath?: string }>).detail
      if (detail.sessionId !== sessionId) return
      if (detail.filePath && detail.filePath !== STATE_FILE_PATH) return
      queryClient.invalidateQueries({ queryKey: queryKeys.solutionApps.state(sessionId) })
    }
    window.addEventListener("blade:workspace-files-changed", handleFilesChanged)
    return () => window.removeEventListener("blade:workspace-files-changed", handleFilesChanged)
  }, [sessionId, queryClient])

  const { data } = useQuery({
    ...solutionAppStateQueryOptions(sessionId),
    enabled: Boolean(sessionId),
    staleTime: 10_000,
  })

  return data ?? null
}
