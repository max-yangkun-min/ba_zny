
import { useQuery } from "@tanstack/react-query"
import { getSessionStats } from "../lib/session-stats-api"

export const sessionStatsQueryKey = (sessionId: string) => ["session-stats", sessionId]

export function useSessionStats(sessionId: string | null | undefined, enabled: boolean) {
  const query = useQuery({
    queryKey: sessionStatsQueryKey(sessionId ?? ""),
    queryFn: ({ signal }) => getSessionStats(sessionId!, { signal }),
    enabled: Boolean(sessionId) && enabled,
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  })

  return {
    data: query.data,
    loading: query.isLoading,
    stale: query.isError && query.data !== undefined,
    unavailable: query.isError && query.data === undefined,
    refetch: query.refetch,
  }
}
