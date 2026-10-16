import { type AgentSession, createInitialSessionState, type SessionState } from "@blade-hq/agent-client/internal"
import { sessionRegistry } from "../../runtime/session-registry"

export interface FakeSession {
  session: AgentSession
  update: (patch: Partial<SessionState>) => void
  dispose: () => void
}

export function registerFakeSession(
  sessionId: string,
  initial: Partial<SessionState> = {},
  methods: Partial<Record<keyof AgentSession, unknown>> = {},
): FakeSession {
  let state: SessionState = { ...createInitialSessionState(sessionId), ...initial }
  const listeners = new Set<() => void>()
  const session = {
    ...methods,
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  } as unknown as AgentSession
  sessionRegistry.registerStatic(sessionId, session)
  return {
    session,
    update: (patch) => {
      state = { ...state, ...patch }
      for (const listener of listeners) listener()
    },
    dispose: () => sessionRegistry.unregisterStatic(sessionId),
  }
}
