/**
 * 把会话统计接到 ChatView 的输入框底部插槽。
 *
 * 失效时机（#2581 D2）：主轮结束、子运行结束、压缩完成、历史被权威替换
 * （rewind / 分支切换 / 导入替换 / 重连后的历史重同步）后重取。
 * 不逐 token 请求；慢的旧响应由 queryKey 隔离，不会覆盖新会话或新分支的数据。
 */

import { useEffect, useRef } from "react"
import { useChatStore } from "@/agent"
import { useSessionStore } from "@/agent/stores/session-store"
import { SessionStatsBadge } from "./SessionStatsBadge"
import { useSessionStats } from "@/hooks/use-session-stats"

export function SessionStatsSlot({ sessionId }: { sessionId: string }) {
  const isStreaming = useChatStore((state) => Boolean(state.isStreaming[sessionId]))
  const compactionId = useChatStore(
    (state) => state.activeCompactions[sessionId]?.compaction_id ?? "",
  )
  const activeSubagents = useChatStore(
    (state) => Object.keys(state.agentLoops[sessionId] ?? {}).length,
  )
  // 历史被权威替换（rewind、分支切换、导入、重连重同步）时这个计数会变。
  const historyRevision = useSessionStore(
    (state) => state.historyWindowRevision[sessionId] ?? 0,
  )
  const { refetch, data, loading, stale, unavailable } = useSessionStats(sessionId, true)
  const wasStreaming = useRef(isStreaming)
  const previousCompactionId = useRef(compactionId)
  const previousSubagents = useRef(activeSubagents)
  const previousRevision = useRef(historyRevision)

  // 主轮结束（流式落到空闲）时结算一次。
  useEffect(() => {
    if (wasStreaming.current && !isStreaming) void refetch()
    wasStreaming.current = isStreaming
  }, [isStreaming, refetch])

  // 压缩结束（活动压缩从有到无）时结算一次。
  useEffect(() => {
    if (previousCompactionId.current && !compactionId) void refetch()
    previousCompactionId.current = compactionId
  }, [compactionId, refetch])

  // 子运行独立结束（活动子智能体数减少）时结算一次：子运行区间是独立结算的。
  useEffect(() => {
    if (activeSubagents < previousSubagents.current) void refetch()
    previousSubagents.current = activeSubagents
  }, [activeSubagents, refetch])

  // rewind / 分支切换 / 导入替换 / 重连后历史被替换时重算。
  useEffect(() => {
    if (historyRevision !== previousRevision.current) void refetch()
    previousRevision.current = historyRevision
  }, [historyRevision, refetch])

  return (
    <SessionStatsBadge
      sessionId={sessionId}
      isStreaming={isStreaming}
      stats={data}
      loading={loading}
      stale={stale}
      unavailable={unavailable}
    />
  )
}
