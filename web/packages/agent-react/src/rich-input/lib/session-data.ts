/**
 * 输入框工具条要读的会话数据：本会话已加载的技能、技能统计、上下文用量、后台任务。
 * 默认实现直接用 BladeClient 请求，一轮回复结束（或收到后台任务事件）时刷新；内置 Web 用
 * React Query 覆盖（由它的事件桥统一失效），见 `RichInputServices`。
 */
import type { BackgroundTask, SessionContextStats } from "@blade-hq/agent-client/internal"
import { useEffect, useRef } from "react"
import { useBladeClient } from "../../context"
import { useSessionHandle, useSessionState } from "../../chat/runtime/session-source"
import type { InputDataState, InputSessionSkill, InputSkillStats } from "../../chat/runtime/input-services"
import { refreshClientQuery, useClientQuery } from "./client-query"

export type {
  InputDataState as SessionDataState,
  InputSessionSkill as SessionSkillSummary,
  InputSkillStats as SkillStats,
} from "../../chat/runtime/input-services"
export type { SessionContextStats }

const sessionPath = (sessionId: string, rest: string) => `/api/sessions/${encodeURIComponent(sessionId)}/${rest}`

/** 回复结束时让这些键过期重拉（有组件在用时）。 */
export function useRefreshWhenRunEnds(sessionId: string | null, keys: string[]) {
  const client = useBladeClient()
  const streaming = useSessionState(sessionId, (state) => state.isStreaming)
  const wasStreaming = useRef(streaming)
  useEffect(() => {
    if (wasStreaming.current && !streaming) {
      for (const key of keys) refreshClientQuery(client, key)
    }
    wasStreaming.current = streaming
  })
}

export function useClientSessionSkills(sessionId: string | null): InputDataState<InputSessionSkill[]> {
  const key = sessionId ? `session-skills:${sessionId}` : null
  const query = useClientQuery<InputSessionSkill[]>(key, (client) =>
    client.json("GET", sessionPath(sessionId ?? "", "skills")),
  )
  useRefreshWhenRunEnds(sessionId, key ? [key] : [])
  return { data: query.data, loading: query.isLoading, error: query.error }
}

export function useClientSkillStats(sessionId: string | null): InputDataState<InputSkillStats> {
  const key = sessionId ? `skill-stats:${sessionId}` : null
  const query = useClientQuery<InputSkillStats>(key, (client) => client.json("GET", sessionPath(sessionId ?? "", "skill-stats")), {
    staleMs: 300_000,
  })
  useRefreshWhenRunEnds(sessionId, key ? [key] : [])
  return { data: query.data, loading: query.isLoading, error: query.error }
}

export function useClientContextStats(sessionId: string | null): InputDataState<SessionContextStats> {
  const key = sessionId ? `context-stats:${sessionId}` : null
  const query = useClientQuery<SessionContextStats>(key, (client) =>
    client.json("GET", sessionPath(sessionId ?? "", "context-stats")),
  )
  useRefreshWhenRunEnds(sessionId, key ? [key] : [])
  return { data: query.data, loading: query.isLoading, error: query.error }
}

export function useClientBackgroundTasks(sessionId: string | null): InputDataState<BackgroundTask[]> {
  const client = useBladeClient()
  const key = sessionId ? `background-tasks:${sessionId}` : null
  const query = useClientQuery<BackgroundTask[]>(key, (c) => c.sessions.listBackgroundTasks(sessionId ?? ""))
  const session = useSessionHandle(sessionId)
  useEffect(() => {
    if (!session || !key) return
    return session.on("backgroundTask", () => refreshClientQuery(client, key))
  }, [client, key, session])
  return { data: query.data, loading: query.isLoading, error: query.error }
}

/** 会话的技能变了（连接器开关插件等）：让默认实现的技能数据重拉。 */
export function refreshClientSessionSkills(client: ReturnType<typeof useBladeClient>, sessionId: string): void {
  refreshClientQuery(client, `session-skills:${sessionId}`)
  refreshClientQuery(client, `skill-stats:${sessionId}`)
}

/** 会话保存的模型（默认实现：请求会话详情，回复结束时刷新）。 */
export function useClientSessionModel(sessionId: string | null): string | null {
  const key = sessionId ? `session-detail:${sessionId}` : null
  const query = useClientQuery(key, (client) => client.sessions.getSession(sessionId ?? ""))
  useRefreshWhenRunEnds(sessionId, key ? [key] : [])
  return query.data?.model ?? null
}
