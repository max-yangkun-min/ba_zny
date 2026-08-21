import { useQuery } from "@tanstack/react-query"
import { getSessionContextStats } from "../api/sessions"

export function useContextStats(sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["context-stats", sessionId],
    queryFn: ({ signal }) => getSessionContextStats(sessionId!, { signal }),
    enabled: Boolean(sessionId),
    refetchInterval: 60_000,
  })

  return {
    data: query.data,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
