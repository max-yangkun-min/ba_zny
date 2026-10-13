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

/** 卸载后延迟释放引用：StrictMode/路由抖动的立即重挂载会在窗口内重新
 * connect（引用计数 +1），延迟 dispose 只把计数减回去，实例得以复用；
 * 真正的卸载则在窗口结束后正常释放订阅。 */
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

  // 当前连接：id + 实例 + 一个递增的「代」号，用于让过期的异步连接结果作废。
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
  // 自动创建去重：StrictMode 双跑时同一组件实例只创建一次会话。
  const createdIdPromiseRef = useRef<Promise<string> | null>(null)
  const onCreatedRef = useRef(options.onSessionCreated)
  onCreatedRef.current = options.onSessionCreated
  const onConnectedRef = useRef(options.onSessionConnected)
  onConnectedRef.current = options.onSessionConnected
  const createOptionsRef = useRef(options.createOptions)
  createOptionsRef.current = options.createOptions
  // 最新的目标 sessionId，供挂载 effect 的异步链读取（不进依赖，避免重连）。
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  // 把「连接到某个 id / 自动创建」封成一次操作；gen 作废过期结果。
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
              // create() 的实例引用立即归还，由下面的 connect() 统一取，避免多挂一份计数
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
            next.dispose() // 已被更新的连接请求取代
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
          createdIdPromiseRef.current = null // 创建失败允许下次重试
          setError(err instanceof Error ? err : new Error(String(err)))
        })
    }
  }, [client])

  // 挂载时建立连接，仅在卸载（或 client 变化）时释放。
  useEffect(() => {
    connect(sessionIdRef.current)
    return () => {
      connRef.current.gen++ // 作废在途的连接结果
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

  // 仅当 sessionId 明确切到「与已连接会话不同」的 id 时才重连。
  // 回填自动创建的 id（sessionId === 已连接 id）在此被跳过。
  useEffect(() => {
    if (!sessionId) return
    if (connRef.current.id === null) return // 首连仍在进行，交给挂载 effect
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
