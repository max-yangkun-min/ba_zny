import type {
  AgentSession,
  CreateSessionRequest,
  SessionState,
} from "@blade-hq/agent-client"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useBladeClient } from "../context"

export interface UseAgentSessionOptions {
  /** 不传 sessionId 时按此配置新建会话；两者都不传则新建默认对话。 */
  createOptions?: CreateSessionRequest
  /** 自动创建出的 sessionId 通过此回调交还调用方持有（重挂载复用的依据）。 */
  onSessionCreated?: (sessionId: string) => void
  /**
   * 会话进入实时事件路由后、历史加载与房间订阅开始前同步执行。
   * 返回的清理函数会在切换会话或卸载时执行。
   */
  onSessionConnected?: (session: AgentSession) => () => void
}

export interface UseAgentSessionResult {
  /** 连接/创建完成前为 null。 */
  session: AgentSession | null
  /** 会话状态快照；session 未就绪时为 null。 */
  state: SessionState | null
  /** 连接或创建失败的错误。 */
  error: Error | null
}

const EMPTY_SUBSCRIBE = () => () => {}

const DISPOSE_DELAY_MS = 1000

/**
 * 连接（或创建）一个会话并订阅其状态。
 *
 * - 优先级：sessionId（连接既有会话）> createOptions（按配置新建）> 默认新建。
 * - 同一 sessionId 重复调用复用同一 AgentSession 实例（SessionHub 引用计数）。
 * - 自动创建只发生一次（含 StrictMode 双跑）；创建出的 id 经 onSessionCreated
 *   交还调用方。
 *
 * **连接与 sessionId 变更分离**：连接在挂载时建立、仅在卸载时释放；只有
 * 当 sessionId 明确切到一个「与当前已连接会话不同」的 id 时才重连。这样宿主
 * （如 Vue 把自动创建的 id 写回 `session-id` 属性）回填同一个 id 不会触发
 * 拆–重连——否则会把正在流式的会话换成新实例、当前渲染整个丢失。
 */
export function useAgentSession(
  sessionId?: string,
  options: UseAgentSessionOptions = {},
): UseAgentSessionResult {
  const client = useBladeClient()
  const [session, setSession] = useState<AgentSession | null>(null)
  const [error, setError] = useState<Error | null>(null)

  const connRef = useRef<{
    id: string | null
    session: AgentSession | null
    cleanup: (() => void) | null
    gen: number
  }>({
    id: null,
    session: null,
    cleanup: null,
    gen: 0,
  })
  const createdIdPromiseRef = useRef<Promise<string> | null>(null)
  const onCreatedRef = useRef(options.onSessionCreated)
  onCreatedRef.current = options.onSessionCreated
  const onConnectedRef = useRef(options.onSessionConnected)
  onConnectedRef.current = options.onSessionConnected
  const createOptionsRef = useRef(options.createOptions)
  createOptionsRef.current = options.createOptions
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  const connect = useMemo(() => {
    return (targetId: string | undefined) => {
      const gen = ++connRef.current.gen
      let pendingCleanup: (() => void) | null = null
      const idPromise = targetId
        ? Promise.resolve(targetId)
        : // biome-ignore lint/suspicious/noAssignInExpressions: ??= 挂 ref 是 StrictMode 下"只创建一次"的关键
          (createdIdPromiseRef.current ??= (createOptionsRef.current?.anonymous
            ? client.sessions.createSessionWithRequest(createOptionsRef.current).then(({ session_id }) => {
                onCreatedRef.current?.(session_id)
                return session_id
              })
            : client.sessions
            .create(createOptionsRef.current ?? {})
            .then((created) => {
              const id = created.sessionId
              created.dispose()
              onCreatedRef.current?.(id)
              return id
            })))

      idPromise
        .then((id) =>
          (createOptionsRef.current?.anonymous ? client.forAnonymousSession(id) : client).hub.connect(id, {
            setup: (next) => {
              pendingCleanup = onConnectedRef.current?.(next) ?? null
            },
          }),
        )
        .then((next) => {
          if (connRef.current.gen !== gen) {
            pendingCleanup?.()
            next.dispose()
            return
          }
          connRef.current.id = next.sessionId
          connRef.current.session = next
          connRef.current.cleanup = pendingCleanup
          setSession(next)
          setError(null)
        })
        .catch((err) => {
          pendingCleanup?.()
          if (connRef.current.gen !== gen) return
          createdIdPromiseRef.current = null
          setError(err instanceof Error ? err : new Error(String(err)))
        })
    }
  }, [client])

  useEffect(() => {
    connect(sessionIdRef.current)
    return () => {
      connRef.current.gen++
      const toRelease = connRef.current.session
      const cleanup = connRef.current.cleanup
      connRef.current.id = null
      connRef.current.session = null
      connRef.current.cleanup = null
      cleanup?.()
      setSession(null)
      if (toRelease) setTimeout(() => toRelease.dispose(), DISPOSE_DELAY_MS)
    }
  }, [connect])

  useEffect(() => {
    if (!sessionId) return
    if (connRef.current.id === null) return
    if (sessionId === connRef.current.id) return
    const previous = connRef.current.session
    const cleanup = connRef.current.cleanup
    connRef.current.id = null
    connRef.current.session = null
    connRef.current.cleanup = null
    cleanup?.()
    if (previous) setTimeout(() => previous.dispose(), DISPOSE_DELAY_MS)
    connect(sessionId)
  }, [sessionId, connect])

  const store = useMemo(
    () => ({
      subscribe: session ? (listener: () => void) => session.subscribe(listener) : EMPTY_SUBSCRIBE,
      getSnapshot: () => (session ? session.getState() : null),
    }),
    [session],
  )
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  return { session, state, error }
}
