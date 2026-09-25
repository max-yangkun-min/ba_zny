/**
 * 内置 Web 的会话来源：把会话登记表（含静态会话、保留区）交给 agent-react 的聊天组件。
 * 组件只通过它读 AgentSession，不直接 import 登记表。
 */
import type { SessionSource } from "@blade-hq/agent-react/internal"
import { sessionRegistry } from "../runtime/session-registry"
import { withSession } from "../runtime/session-actions"

export const registrySessionSource: SessionSource = {
  subscribe: (listener) => sessionRegistry.subscribe(listener),
  getSession: (sessionId) => sessionRegistry.get(sessionId),
  // 首次进入会话、历史还在加载（刚创建的会话不算：它本来就没有历史）
  isHistoryLoading: (sessionId) => {
    if (!sessionId || sessionRegistry.isFresh(sessionId)) return false
    const entry = sessionRegistry.getEntry(sessionId)
    return !entry || entry.bootstrapping
  },
  planRevealRevision: (sessionId) => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
  // 登记表里的实例在首次加载完成前就可见：动作等它就绪（与内置 Web 其他发送入口同一条路径）
  whenReady: withSession,
}
