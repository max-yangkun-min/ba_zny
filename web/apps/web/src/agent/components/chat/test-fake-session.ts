/**
 * 测试专用：把一份手写的会话状态登记成静态会话。叶子组件经 `useSessionState` / `useSessionHandle`
 * 读到的就是它，不需要真的连 socket、拉历史。只给单元测试用，产品代码不要引用。
 */
import { type AgentSession, createInitialSessionState, type SessionState } from "@blade-hq/agent-client/internal"
import { sessionRegistry } from "../../runtime/session-registry"

export interface FakeSession {
  /** 登记进去的实例；`methods` 里传入的动作（如 locateEntry）挂在它上面，可直接断言。 */
  session: AgentSession
  /** 改状态并通知订阅方（相当于 SDK 收到事件后的一次更新）。 */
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
