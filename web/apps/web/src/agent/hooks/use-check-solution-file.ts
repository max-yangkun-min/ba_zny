import { useCallback } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../api/client"

export function useCheckSolutionFile(sessionId: string | null) {
  const queryClient = useQueryClient()

  const { data } = useQuery({
    queryKey: ["sessions", sessionId, "solution-file"],
    queryFn: async () => {
      if (!sessionId) return false
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/check-solution-file`)
      return (response as { exists: boolean }).exists
    },
    enabled: !!sessionId,
    staleTime: 5000,
    gcTime: 10000,
  })

  const refetch = useCallback(() => {
    return queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "solution-file"] })
  }, [queryClient, sessionId])

  return {
    exists: data ?? false,
    refetch,
  }
}
