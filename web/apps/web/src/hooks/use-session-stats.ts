/**
 * 全会话统计查询。
 *
 * 失效时机由调用方按生命周期触发（主轮结束、子运行结束、取消/失败、压缩完成、
 * rewind/分支变更、导入替换、重连），不逐 token 请求（#2581 D2）。
 */

import { useQuery } from "@tanstack/react-query"
import { getSessionStats } from "../lib/session-stats-api"

export const sessionStatsQueryKey = (sessionId: string) => ["session-stats", sessionId]

export function useSessionStats(sessionId: string | null | undefined, enabled: boolean) {
  const query = useQuery({
    queryKey: sessionStatsQueryKey(sessionId ?? ""),
    queryFn: ({ signal }) => getSessionStats(sessionId!, { signal }),
    enabled: Boolean(sessionId) && enabled,
    // 统计只在明确的结算事件后失效重取；窗口聚焦不重取，避免无谓的全历史折叠。
    refetchOnWindowFocus: false,
    staleTime: Number.POSITIVE_INFINITY,
  })

  return {
    data: query.data,
    loading: query.isLoading,
    // 失败时保留上一次结果，并明确标成陈旧，不把旧值当最新真值。
    stale: query.isError && query.data !== undefined,
    unavailable: query.isError && query.data === undefined,
    refetch: query.refetch,
  }
}
