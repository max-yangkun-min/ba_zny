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

/** 登记表里这个会话的条目（实例 + 加载进度）；不持有。 */
export function useSessionEntry(sessionId: string | null | undefined): SessionEntrySnapshot | undefined {
  return useSyncExternalStore(
    subscribeRegistry,
    () => sessionRegistry.getEntry(sessionId),
    () => sessionRegistry.getEntry(sessionId),
  )
}

/** 会话实例（给动作用），不订阅状态变化；不持有。 */
export function useSessionHandle(sessionId: string | null | undefined): AgentSession | null {
  return useSessionEntry(sessionId)?.session ?? null
}

export function getAgentSession(sessionId: string | null | undefined): AgentSession | undefined {
  return sessionRegistry.get(sessionId)
}

/**
 * 读一小块会话状态；会话还没有实例时对空状态求值。
 *
 * selector 应直接返回 SessionState 里的字段或基本值（引用在未变化时稳定）；需要派生数组 / 对象时
 * 在组件里用 useMemo 基于返回值派生，否则每次状态变化都会产生新引用、触发重渲染。
 */
export function useSessionState<T>(
  sessionId: string | null | undefined,
  selector: (state: SessionState) => T,
): T {
  const session = useSessionHandle(sessionId)
  // 调用方传的通常是内联函数（可能闭包了 props）：每次渲染取最新的，按「状态 + selector」缓存结果。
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
        // selector 换了但结果没变（常见：内联函数取同一个字段）时沿用旧值，避免多余渲染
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
  /** 会话状态快照；还没有实例时为空状态（不是 null），调用方不必到处判空。 */
  state: SessionState
  /** 首次进入会话，历史与订阅还没就绪。 */
  bootstrapping: boolean
  error: Error | null
}

/** 持有一个会话并订阅它的完整状态。sessionId 为空时什么都不做。 */
export function useAgentSession(sessionId: string | null | undefined): UseAgentSessionResult {
  // 换身份 / 换后端后登记表作废了旧实例，按新的代号重新持有，界面不会停在已释放的实例上。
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

/** 计划实时揭示计数（CurrentPlanPanel 据此自动展开）。 */
export function usePlanRevealRevision(sessionId: string | null | undefined): number {
  return useSyncExternalStore(
    subscribeRegistry,
    () => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
    () => (sessionId ? sessionRegistry.planRevealRevision(sessionId) : 0),
  )
}

/** 首次进入会话、历史还在加载（刚创建的会话不算：它本来就没有历史）。 */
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
