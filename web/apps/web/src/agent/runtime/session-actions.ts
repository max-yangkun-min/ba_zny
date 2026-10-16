/**
 * 非 React 代码对会话发起的动作（发送、停止、压缩）。实例从 session-registry 取；还没有实例时临时
 * 持有一份、等 bootstrap 完成再执行（例如首页新建会话后立即发出第一条消息）。
 */
import type { AgentSession, MessageContent } from "@blade-hq/agent-client"
import { buildPendingAskUserAnswer, type ChatSendExtras, sendToSession } from "@blade-hq/agent-react/internal"
import type { SessionInfo } from "../schemas/session"
import { useSessionStore } from "../stores/session-store"
import { queryKeys } from "@/lib/query-keys"
import { getSessionQueryClient, registerSessionInCaches } from "./session-cache"
import { sessionRegistry } from "./session-registry"

export type SessionSendExtras = ChatSendExtras

export async function withSession<T>(sessionId: string, run: (session: AgentSession) => Promise<T>): Promise<T> {
  const existing = sessionRegistry.getEntry(sessionId)
  if (existing && !existing.bootstrapping && !existing.error) return run(existing.session)
  const { ready, release } = sessionRegistry.hold(sessionId)
  try {
    return await run(await ready)
  } finally {
    release()
  }
}

export { buildPendingAskUserAnswer }

export function sendSessionMessage(
  sessionId: string,
  message: MessageContent,
  mode?: string,
  askUserAnswer?: Record<string, unknown>,
  extras: SessionSendExtras = {},
): Promise<boolean> {
  return withSession(sessionId, (session) => sendToSession(session, message, mode, askUserAnswer, extras))
}

export function stopSession(sessionId: string): Promise<Record<string, unknown>> {
  return withSession(sessionId, (session) => session.stop())
}

export function compactSession(sessionId: string): Promise<Record<string, unknown>> {
  return withSession(sessionId, (session) => session.compact())
}

export function reloadSessionHistory(sessionId: string): Promise<boolean> {
  void getSessionQueryClient()?.invalidateQueries({ queryKey: queryKeys.sessions.detail(sessionId) })
  return sessionRegistry.get(sessionId)?.reloadHistory() ?? Promise.resolve(false)
}

export function registerCreatedSession(
  session: SessionInfo,
  mode?: "planning" | "executing",
  options: { fresh?: boolean } = {},
): void {
  const fresh = options.fresh ?? true
  registerSessionInCaches(session, { fresh })
  if (fresh) sessionRegistry.markFresh(session.id)
  if (mode) useSessionStore.getState().setMode(session.id, mode)
}
