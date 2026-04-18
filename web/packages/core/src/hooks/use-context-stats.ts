import { useQuery } from "@tanstack/react-query"
import { getSessionContextStats, type SessionContextStats } from "../api/sessions"

const EMPTY_CONTEXT_STATS: SessionContextStats = {
  tokens_used: 0,
  context_window: 0,
  compaction_ratio: 0,
}

export function useContextStats(sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["context-stats", sessionId],
    queryFn: ({ signal }) => getSessionContextStats(sessionId!, { signal }),
    enabled: Boolean(sessionId),
    refetchInterval: 60_000,
  })

  return {
    data: query.data ?? EMPTY_CONTEXT_STATS,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
