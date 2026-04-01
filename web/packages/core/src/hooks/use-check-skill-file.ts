import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../api/client"

export function useCheckSkillFile(sessionId: string | null) {
  const queryClient = useQueryClient()

  const { data } = useQuery({
    queryKey: ["sessions", sessionId, "skill-file"],
    queryFn: async () => {
      if (!sessionId) return false
      const response = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/check-skill-file`)
      return (response as { exists: boolean }).exists
    },
    enabled: !!sessionId, // Only run if sessionId is provided
    staleTime: 5000, // Cache for 5 seconds
    gcTime: 10000, // Garbage collect after 10 seconds
  })

  // Method to manually refresh the check
  const refetch = () => {
    return queryClient.invalidateQueries({ queryKey: ["sessions", sessionId, "skill-file"] })
  }

  return {
    exists: data ?? false,
    refetch,
  }
}
