/**
 * 内置 Web 读取会话运行时的 React 入口。数据全部来自 agent-client 的 AgentSession（经 session-registry）。
 *
 * - `useAgentSession(id)`：持有会话（没有实例时创建并 bootstrap），返回实例、状态快照与加载进度。
 *   页面级 / 会话级容器（聊天视图、路由桥、浮窗、插件侧栏）用它。
 * - `useSessionState(id, selector)`：只读已存在的实例，不持有。叶子组件用它按需取一小块状态，
 *   selector 返回稳定引用（SessionState 的子结构在未变化时引用不变），避免每个 token 触发重渲染。
 * - `getAgentSession(id)`：非 React 代码取实例（发送、停止等动作）。
 */
import {
  type AgentSession,
  createInitialSessionState,
  type SessionState,
} from "@blade-hq/agent-client/internal"
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { type SessionEntrySnapshot, sessionRegistry } from "./session-registry"

const EMPTY_STATE: SessionState = createInitialSessionState("")
const noopSubscribe = () => () => {}

function subscribeRegistry(listener: () => void) {
  return sessionRegistry.subscribe(listener)
}

export function useSessionEntry(sessionId: string | null | undefined): SessionEntrySnapshot | undefined {
  return useSyncExternalStore(
    subscribeRegistry,
    () => sessionRegistry.getEntry(sessionId),
    () => sessionRegistry.getEntry(sessionId),
  )
}

export function useSessionHandle(sessionId: string | null | undefined): AgentSession | null {
  return useSessionEntry(sessionId)?.session ?? null
}

export function getAgentSession(sessionId: string | null | undefined): AgentSession | undefined {
  return sessionRegistry.get(sessionId)
}

export function useSessionState<T>(
  sessionId: string | null | undefined,
  selector: (state: SessionState) => T,
): T {
  const session = useSessionHandle(sessionId)
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const store = useMemo(() => {
    let lastState: SessionState | null = null
    let lastSelector: ((state: SessionState) => T) | null = null
    let lastSelected: T
    const getSnapshot = () => {
      const state = session ? session.getState() : EMPTY_STATE
      const current = selectorRef.current
      if (state !== lastState || current !== lastSelector) {
        const next = current(state)
        if (!(lastState !== null && Object.is(next, lastSelected))) lastSelected = next
        lastState = state
        lastSelector = current
      }
      return lastSelected
    }
    return {
      subscribe: session ? (listener: () => void) => session.subscribe(listener) : noopSubscribe,
      getSnapshot,
    }
  }, [session])
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export interface UseAgentSessionResult {
  session: AgentSession | null
  state: SessionState
  bootstrapping: boolean
  error: Error | null
}

export function useAgentSession(sessionId: string | null | undefined): UseAgentSessionResult {
  const generation = useSyncExternalStore(
    subscribeRegistry,
    () => sessionRegistry.getGeneration(),
    () => sessionRegistry.getGeneration(),
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: generation 只作重新持有的触发条件
  useEffect(() => {
    if (!sessionId) return
    return sessionRegistry.acquire(sessionId)
  }, [sessionId, generation])
  const entry = useSessionEntry(sessionId)
  const session = entry?.session ?? null
  const state = useSessionState(sessionId, (current) => current)
  return {
    session,
    state,
    bootstrapping: session ? (entry?.bootstrapping ?? false) : Boolean(sessionId),
    error: entry?.error ?? null,
  }
}

export function usePlanRevealRevision(sessionId: string | null | undefined): number {
  return useSyncExternalStore(
    subscribeRegistry,
    () => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
    () => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
  )
}

export function useIsSessionHistoryLoading(sessionId: string | null | undefined): boolean {
  const entry = useSessionEntry(sessionId)
  const fresh = useSyncExternalStore(
    subscribeRegistry,
    () => sessionRegistry.isFresh(sessionId),
    () => sessionRegistry.isFresh(sessionId),
  )
  if (!sessionId || fresh) return false
  return !entry || entry.bootstrapping
}
