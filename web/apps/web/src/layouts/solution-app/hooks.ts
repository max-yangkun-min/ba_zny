import { apiFetchText } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import type { SolutionAppState } from "@blade-hq/agent-kit/react"

const STATE_FILE_PATH = ".ui/state.json"

export function useSolutionAppState(sessionId: string | null): SolutionAppState | null {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!sessionId) return
    function handleFilesChanged(event: Event) {
      const detail = (event as CustomEvent<{ sessionId: string; filePath?: string }>).detail
      if (detail.sessionId !== sessionId) return
      if (detail.filePath && detail.filePath !== STATE_FILE_PATH) return
      queryClient.invalidateQueries({ queryKey: ["solution-app-state", sessionId] })
    }
    window.addEventListener("blade:workspace-files-changed", handleFilesChanged)
    return () => window.removeEventListener("blade:workspace-files-changed", handleFilesChanged)
  }, [sessionId, queryClient])

  const { data } = useQuery({
    queryKey: ["solution-app-state", sessionId],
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
    enabled: Boolean(sessionId),
    staleTime: 10_000,
  })

  return data ?? null
}
