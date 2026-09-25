/**
 * 聊天组件读会话状态的来源。组件只认 `AgentSession`，不关心实例由谁持有：
 * 内置 Web 用自己的会话登记表（含静态会话、保留区），SDK 的 ChatView / `<blade-chat>` / 插件
 * 用 `useAgentSession` 持有的那一个实例（`createSingleSessionSource`）。
 */
import { type AgentSession, createInitialSessionState, type SessionState } from "@blade-hq/agent-client/internal"
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { isPlanUpdateTool, parsePlanUpdate } from "../../components/PlanUpdateBlock"

export interface SessionSource {
  subscribe(listener: () => void): () => void
  getSession(sessionId: string | null | undefined): AgentSession | undefined
  /** 首次进入会话、历史还没就绪（刚创建的会话不算）。 */
  isHistoryLoading(sessionId: string | null | undefined): boolean
  /** 计划实时揭示计数：只在实时成功的 update_plan 后递增，任务进度面板据此自动展开。 */
  planRevealRevision(sessionId: string | null | undefined): number
  /**
   * 在会话就绪（历史与订阅都加载完）后执行动作。来源里的实例可能在首次加载完成前就已可见，
   * 这时直接发送会拿着空状态判断（比如看不到正在等回答的子提问）。不提供时来源里的实例总是就绪的。
   */
  whenReady?<T>(sessionId: string, run: (session: AgentSession) => Promise<T>): Promise<T>
}

const EMPTY_SOURCE: SessionSource = {
  subscribe: () => () => {},
  getSession: () => undefined,
  isHistoryLoading: () => false,
  planRevealRevision: () => 0,
}

const SessionSourceContext = createContext<SessionSource>(EMPTY_SOURCE)

export function SessionSourceProvider({ source, children }: { source: SessionSource; children: ReactNode }) {
  return <SessionSourceContext.Provider value={source}>{children}</SessionSourceContext.Provider>
}

export function useSessionSource(): SessionSource {
  return useContext(SessionSourceContext)
}

/** 由单个会话实例组成的来源（SDK 聊天界面用）。 */
class SingleSessionSource implements SessionSource {
  private session: AgentSession | null = null
  private loading = false
  private readonly listeners = new Set<() => void>()
  private readonly revisions = new Map<string, number>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSession = (sessionId: string | null | undefined) => {
    const current = this.session
    return current && (!sessionId || current.sessionId === sessionId) ? current : undefined
  }

  isHistoryLoading = (sessionId: string | null | undefined) => {
    if (!this.session) return this.loading
    return (!sessionId || this.session.sessionId === sessionId) && this.loading
  }

  planRevealRevision = (sessionId: string | null | undefined) =>
    sessionId ? (this.revisions.get(sessionId) ?? 0) : 0

  update(session: AgentSession | null, loading: boolean) {
    if (this.session === session && this.loading === loading) return
    this.session = session
    this.loading = loading
    this.notify()
  }

  /** 只认实时成功的根回路 update_plan：历史加载与断线补数不算「新揭示」。 */
  watchPlan(session: AgentSession): () => void {
    return session.on("toolResult", ({ toolCall, turn, source }) => {
      if (
        source === "reconnect_replay" ||
        (turn.loop_id || "root") !== "root" ||
        toolCall.status !== "done" ||
        !isPlanUpdateTool(toolCall) ||
        !parsePlanUpdate(toolCall.arguments)
      ) {
        return
      }
      this.revisions.set(session.sessionId, (this.revisions.get(session.sessionId) ?? 0) + 1)
      this.notify()
    })
  }

  private notify() {
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * 由单个会话实例组成的来源（SDK 聊天界面、插件用）。实例还没就绪时传 null；
 * `loading` 表示正在连接或加载历史。
 */
export function useSingleSessionSource(session: AgentSession | null, loading: boolean): SessionSource {
  const [source] = useState(() => new SingleSessionSource())
  useLayoutEffect(() => {
    source.update(session, loading)
  }, [source, session, loading])
  useEffect(() => (session ? source.watchPlan(session) : undefined), [source, session])
  return source
}

const EMPTY_STATE: SessionState = createInitialSessionState("")
const noopSubscribe = () => () => {}

/** 会话实例（给动作用），不订阅状态变化。 */
export function useSessionHandle(sessionId: string | null | undefined): AgentSession | null {
  const source = useSessionSource()
  return useSyncExternalStore(
    source.subscribe,
    () => source.getSession(sessionId) ?? null,
    () => source.getSession(sessionId) ?? null,
  )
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

/** 首次进入会话、历史还在加载。 */
export function useIsSessionHistoryLoading(sessionId: string | null | undefined): boolean {
  const source = useSessionSource()
  return useSyncExternalStore(
    source.subscribe,
    () => source.isHistoryLoading(sessionId),
    () => source.isHistoryLoading(sessionId),
  )
}

/** 计划实时揭示计数。 */
export function usePlanRevealRevision(sessionId: string | null | undefined): number {
  const source = useSessionSource()
  return useSyncExternalStore(
    source.subscribe,
    () => source.planRevealRevision(sessionId),
    () => source.planRevealRevision(sessionId),
  )
}

const CurrentChatSessionContext = createContext<string | null>(null)

/** 当前聊天面板对应的会话；叶子组件没拿到 sessionId prop 时用它兜底。 */
export function CurrentChatSessionProvider({ sessionId, children }: { sessionId: string | null; children: ReactNode }) {
  return <CurrentChatSessionContext.Provider value={sessionId}>{children}</CurrentChatSessionContext.Provider>
}

export function useCurrentChatSessionId(): string | null {
  return useContext(CurrentChatSessionContext)
}
