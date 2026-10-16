import type { SessionSource } from "@blade-hq/agent-react/internal"
import { sessionRegistry } from "../runtime/session-registry"
import { withSession } from "../runtime/session-actions"

export const registrySessionSource: SessionSource = {
  subscribe: (listener) => sessionRegistry.subscribe(listener),
  getSession: (sessionId) => sessionRegistry.get(sessionId),
  isHistoryLoading: (sessionId) => {
    if (!sessionId || sessionRegistry.isFresh(sessionId)) return false
    const entry = sessionRegistry.getEntry(sessionId)
    return !entry || entry.bootstrapping
  },
  planRevealRevision: (sessionId) => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
  whenReady: withSession,
}
