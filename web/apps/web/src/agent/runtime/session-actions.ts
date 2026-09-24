/**
 * 非 React 代码对会话发起的动作（发送、停止、压缩）。实例从 session-registry 取；还没有实例时临时
 * 持有一份、等 bootstrap 完成再执行（例如首页新建会话后立即发出第一条消息）。
 */
import type { AgentSession, MessageContent, SendOptions, SessionState } from "@blade-hq/agent-client"
import type { SessionInfo } from "../schemas/session"
import { useSessionStore } from "../stores/session-store"
import { queryKeys } from "@/lib/query-keys"
import { getSessionQueryClient, registerSessionInCaches } from "./session-cache"
import { sessionRegistry } from "./session-registry"

export interface SessionSendExtras {
  model?: string
  thinkingOverride?: boolean
  reasoningLevel?: string
  kbIds?: number[]
  whatif?: SendOptions["whatif"]
  replayDecision?: SendOptions["replayDecision"]
  /**
   * 声明「会话在跑就把这条消息放进等待队列」。只有渲染了队列面板、能展示等待消息的宿主才该传：
   * 没有面板时排队等于消息凭空消失。
   */
  queueWhenRunning?: boolean
}

/** 取得可用的会话实例：已持有的直接用，否则临时持有一份等它就绪。 */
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

/**
 * 等待回答时直接在输入框里打字：把这段文字当作最近一个子回路 AskUserQuestion 的自由作答，
 * 服务端据此恢复运行，而不是另起一轮。
 */
export function buildPendingAskUserAnswer(
  state: SessionState,
  message: MessageContent,
): Record<string, unknown> | undefined {
  if (state.status !== "waiting_for_input") return undefined
  const text = extractMessageText(message)
  if (!text) return undefined
  for (let turnIndex = state.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = state.turns[turnIndex]
    if (turn.loop_id === "root" || turn.role !== "assistant") continue
    for (let toolIndex = turn.tool_calls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const toolCall = turn.tool_calls[toolIndex]
      if (toolCall.status !== "awaiting_answer") continue
      if (!toolCall.tool_name.includes("AskUserQuestion")) continue
      return { tool_call_id: toolCall.id, selections: {}, custom: { "0": text } }
    }
  }
  return undefined
}

function extractMessageText(message: MessageContent): string {
  if (typeof message === "string") return message.trim()
  return message
    .filter((part) => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n")
    .trim()
}

/** 向会话发送一条消息。返回服务端是否接受（或已改道进等待队列）。 */
export function sendSessionMessage(
  sessionId: string,
  message: MessageContent,
  mode?: string,
  askUserAnswer?: Record<string, unknown>,
  extras: SessionSendExtras = {},
): Promise<boolean> {
  return withSession(sessionId, (session) =>
    session.send(message, {
      mode,
      askUserAnswer: askUserAnswer ?? buildPendingAskUserAnswer(session.getState(), message),
      model: extras.model,
      thinkingOverride: extras.thinkingOverride,
      reasoningLevel: extras.reasoningLevel,
      kbIds: extras.kbIds,
      whatif: extras.whatif,
      replayDecision: extras.replayDecision,
      queueWhenRunning: extras.queueWhenRunning,
    }),
  )
}

export function stopSession(sessionId: string): Promise<Record<string, unknown>> {
  return withSession(sessionId, (session) => session.stop())
}

export function compactSession(sessionId: string): Promise<Record<string, unknown>> {
  return withSession(sessionId, (session) => session.compact())
}

/**
 * 历史被外部改写（rewind / checkout / 切换分支）后整窗重载，并让会话详情（状态、标题）重新取一次。
 * 会话没被持有时只刷新详情。
 */
export function reloadSessionHistory(sessionId: string): Promise<boolean> {
  void getSessionQueryClient()?.invalidateQueries({ queryKey: queryKeys.sessions.detail(sessionId) })
  return sessionRegistry.get(sessionId)?.reloadHistory() ?? Promise.resolve(false)
}

/**
 * 登记一个会话（替代旧 session-store.registerCreatedSession）：写详情缓存；`fresh`（默认 true，本地刚
 * 新建）时标记「没有历史可等」并让侧栏知道；给了 `mode` 时作为下一条消息的模式。
 * 直接打开 URL 时从服务端读到的既有会话要传 `fresh: false`，否则加载期间不显示加载态。
 */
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
