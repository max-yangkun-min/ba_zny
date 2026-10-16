
import { useEffect, useRef } from "react"
import { useSessionState } from "@/agent"
import { SessionStatsBadge } from "./SessionStatsBadge"
import { useSessionStats } from "@/hooks/use-session-stats"

export function SessionStatsSlot({ sessionId }: { sessionId: string }) {
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const compactionId = useSessionState(sessionId, (state) => state.activeCompaction?.compaction_id ?? "")
  const activeSubagents = useSessionState(sessionId, (state) => Object.keys(state.agentLoops).length)
  const historyRevision = useSessionState(sessionId, (state) => state.historyRevision)
  const { refetch, data, loading, stale, unavailable } = useSessionStats(sessionId, true)
  const wasStreaming = useRef(isStreaming)
  const previousCompactionId = useRef(compactionId)
  const previousSubagents = useRef(activeSubagents)
  const previousRevision = useRef(historyRevision)

  useEffect(() => {
    if (wasStreaming.current && !isStreaming) void refetch()
    wasStreaming.current = isStreaming
  }, [isStreaming, refetch])

  useEffect(() => {
    if (previousCompactionId.current && !compactionId) void refetch()
    previousCompactionId.current = compactionId
  }, [compactionId, refetch])

  useEffect(() => {
    if (activeSubagents < previousSubagents.current) void refetch()
    previousSubagents.current = activeSubagents
  }, [activeSubagents, refetch])

  useEffect(() => {
    if (historyRevision !== previousRevision.current) void refetch()
    previousRevision.current = historyRevision
  }, [historyRevision, refetch])

  return (
    <SessionStatsBadge
      isStreaming={isStreaming}
      stats={data}
      loading={loading}
      stale={stale}
      unavailable={unavailable}
    />
  )
}
