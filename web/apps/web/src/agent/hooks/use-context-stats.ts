import { useQuery } from "@tanstack/react-query"
import { getSessionContextStats } from "../api/sessions"

export function useContextStats(sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["context-stats", sessionId],
    queryFn: ({ signal }) => getSessionContextStats(sessionId!, { signal }),
    enabled: Boolean(sessionId),
    // 不轮询：回复结束、压缩等会改变上下文用量的事件已经让这份缓存失效（event-bridge）。
  })

  return {
    data: query.data,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
