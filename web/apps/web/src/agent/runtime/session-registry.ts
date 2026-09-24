/**
 * 内置 Web 持有的 AgentSession 登记表。
 *
 * - 持有：`acquire(id)` 经 `client.hub.connect` 取得（或复用）实例，返回的函数归还；Hub 按引用计数
 *   决定何时退订。组件卸载延迟归还，StrictMode / 路由抖动的立即重挂载直接复用实例。
 * - 保留区：最近打开的几个会话不释放（`retain`），切回时直接读现有状态、不重拉历史；被挤出保留区的
 *   会话改为状态订阅（`hub.watchStatus`），列表状态与完成通知不断。
 * - 实例在 `connect` 的 setup 阶段就登记：bootstrap 期间界面也能拿到实例（显示加载态、发送）。
 * - 每个实例只装一次会话副作用（session-effects）。
 */
import type { AgentSession, BladeClient } from "@blade-hq/agent-client"
import { installSessionEffects } from "./session-effects"

/** 保留区大小：切回这几个会话不重拉历史；再多会让后台会话持续收完整事件流。 */
const RETAINED_SESSION_LIMIT = 3
/** 卸载后延迟归还，覆盖 StrictMode 双跑与路由抖动的立即重挂载。 */
const RELEASE_DELAY_MS = 1_000

interface Entry {
  session: AgentSession
  bootstrapping: boolean
  error: Error | null
  /** 本登记表在 Hub 上持有的份数（每次 acquire +1，归还 -1）。 */
  holds: number
  cleanupEffects: () => void
}

export interface SessionEntrySnapshot {
  session: AgentSession
  bootstrapping: boolean
  error: Error | null
}

type Listener = () => void

class SessionRegistry {
  private client: BladeClient | null = null
  private readonly entries = new Map<string, Entry>()
  private readonly snapshots = new Map<string, SessionEntrySnapshot>()
  private readonly listeners = new Set<Listener>()
  /** 保留区：最近使用在前。值是归还那一份持有的函数。 */
  private readonly retained = new Map<string, () => void>()
  private readonly statusWatches = new Map<string, () => void>()
  private readonly freshSessions = new Set<string>()
  /** 还没被任何入口领走的「开场白自动发送资格」（见 consumeAutoStart）。 */
  private readonly autoStartPending = new Set<string>()
  private readonly planRevealRevisions = new Map<string, number>()
  /** 只展示历史的静态会话（分享页、开发调试页）：不经过 Hub，不连 socket、不发请求。 */
  private readonly staticSessions = new Set<string>()
  /** 登记表换身份时递增：旧身份的在途 connect 结果不再写回。 */
  private generation = 0

  private bootstrapErrorHandler: ((sessionId: string, error: unknown) => void) | null = null

  /** 进入会话失败时的宿主处理（例如会话已被删除或无权访问时移出列表并离开路由）。 */
  onBootstrapError(handler: ((sessionId: string, error: unknown) => void) | null): void {
    this.bootstrapErrorHandler = handler
  }

  /** 换身份 / 换后端时递增；挂着的 useAgentSession 据此重新持有。 */
  getGeneration(): number {
    return this.generation
  }

  attach(client: BladeClient): void {
    if (this.client === client) return
    this.reset()
    this.client = client
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /** 当前实例与 bootstrap 进度；没有持有时为 undefined。引用稳定，可直接给 useSyncExternalStore。 */
  getEntry(sessionId: string | null | undefined): SessionEntrySnapshot | undefined {
    return sessionId ? this.snapshots.get(sessionId) : undefined
  }

  get(sessionId: string | null | undefined): AgentSession | undefined {
    return this.getEntry(sessionId)?.session
  }

  private publish(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (entry) {
      this.snapshots.set(sessionId, {
        session: entry.session,
        bootstrapping: entry.bootstrapping,
        error: entry.error,
      })
    } else {
      this.snapshots.delete(sessionId)
    }
    this.notify()
  }

  /**
   * 登记一个静态会话（`AgentSession.fromTurns`）。再次登记同一个 id 会替换实例（开发调试页逐帧回放）。
   */
  registerStatic(sessionId: string, session: AgentSession): void {
    this.staticSessions.add(sessionId)
    this.entries.get(sessionId)?.cleanupEffects()
    this.entries.set(sessionId, {
      session,
      bootstrapping: false,
      error: null,
      holds: 0,
      cleanupEffects: () => undefined,
    })
    this.publish(sessionId)
  }

  unregisterStatic(sessionId: string): void {
    if (!this.staticSessions.delete(sessionId)) return
    this.entries.delete(sessionId)
    this.publish(sessionId)
  }

  isStatic(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.staticSessions.has(sessionId))
  }

  /** 持有一个会话（没有实例时创建并 bootstrap）。返回的函数归还这一份。 */
  acquire(sessionId: string, options: { delayRelease?: boolean } = {}): () => void {
    return this.hold(sessionId, options).release
  }

  /** 同 acquire，另外给出 bootstrap 完成（历史与订阅就绪）的 Promise，供非 React 的动作等待。 */
  hold(
    sessionId: string,
    options: { delayRelease?: boolean } = {},
  ): { ready: Promise<AgentSession>; release: () => void } {
    if (this.staticSessions.has(sessionId)) {
      const session = this.entries.get(sessionId)?.session
      if (session) return { ready: Promise.resolve(session), release: () => undefined }
    }
    const client = this.client
    if (!client) {
      // 只会出现在 bootstrap 之前（单元测试、宿主尚未装配）：拿不到实例，界面按空会话渲染。
      const ready = Promise.reject(new Error("SessionRegistry 尚未绑定 BladeClient"))
      ready.catch(() => undefined)
      return { ready, release: () => undefined }
    }
    const generation = this.generation
    let released = false
    let acquired: AgentSession | null = null
    // 同一轮里 connect 失败时 Hub 已经强制释放，不能再 dispose 一次。
    let failed = false

    const pending = client.hub.connect(sessionId, {
      setup: (session) => {
        if (generation !== this.generation) return
        acquired = session
        const current = this.entries.get(sessionId)
        if (current && current.session === session) {
          current.holds += 1
          return
        }
        current?.cleanupEffects()
        this.entries.set(sessionId, {
          session,
          bootstrapping: true,
          error: null,
          holds: 1,
          cleanupEffects: installSessionEffects(session),
        })
        this.publish(sessionId)
      },
    })
    pending.then(
      (session) => {
        if (generation !== this.generation) return
        const entry = this.entries.get(sessionId)
        if (entry?.session === session && entry.bootstrapping) {
          entry.bootstrapping = false
          // 「刚创建、没有历史可等」只影响第一次加载的加载态，加载完成就清掉。开场白的自动发送资格
          // 与它分开（autoStartPending），由发送方显式领取，不受加载先后影响。
          this.freshSessions.delete(sessionId)
          this.publish(sessionId)
        }
      },
      (error: unknown) => {
        failed = true
        if (generation !== this.generation) return
        const entry = this.entries.get(sessionId)
        if (entry && entry.session === acquired) {
          entry.cleanupEffects()
          this.entries.delete(sessionId)
          // 失败原因留给界面：实例已被 Hub 释放，下次 acquire 会重新创建
          this.snapshots.set(sessionId, {
            session: entry.session,
            bootstrapping: false,
            error: error instanceof Error ? error : new Error(String(error)),
          })
          this.notify()
          this.bootstrapErrorHandler?.(sessionId, error)
        }
      },
    )

    const release = () => {
      if (released) return
      released = true
      if (failed || generation !== this.generation || !acquired) return
      const session = acquired
      const entry = this.entries.get(sessionId)
      if (entry?.session === session) {
        entry.holds -= 1
        if (entry.holds <= 0) {
          entry.cleanupEffects()
          this.entries.delete(sessionId)
          this.publish(sessionId)
        }
      }
      session.dispose()
    }
    return {
      ready: pending,
      release: () => {
        if (options.delayRelease === false) {
          release()
          return
        }
        setTimeout(release, RELEASE_DELAY_MS)
      },
    }
  }

  /**
   * 把会话放进保留区（通常是用户刚切到的会话）。已在保留区的挪到最前；超出上限的最旧一个归还持有，
   * 改为状态订阅。
   */
  retain(sessionId: string): void {
    if (this.staticSessions.has(sessionId)) return
    const existing = this.retained.get(sessionId)
    if (existing) {
      this.retained.delete(sessionId)
      this.retained.set(sessionId, existing)
    } else {
      this.retained.set(sessionId, this.acquire(sessionId, { delayRelease: false }))
      this.statusWatches.get(sessionId)?.()
      this.statusWatches.delete(sessionId)
    }
    while (this.retained.size > RETAINED_SESSION_LIMIT) {
      const [oldest, release] = this.retained.entries().next().value as [string, () => void]
      this.retained.delete(oldest)
      this.watchStatus(oldest)
      release()
    }
  }

  /** 只要运行状态（列表状态、完成通知），不持有完整会话。 */
  watchStatus(sessionId: string): void {
    if (!this.client || this.statusWatches.has(sessionId) || this.retained.has(sessionId)) return
    this.statusWatches.set(sessionId, this.client.hub.watchStatus(sessionId))
  }

  /** 本地刚创建的会话：第一次加载不显示历史加载态，并且带一份开场白自动发送资格。 */
  markFresh(sessionId: string): void {
    this.freshSessions.add(sessionId)
    this.autoStartPending.add(sessionId)
    this.notify()
  }

  /** 第一次加载还没完成的本地新建会话（界面据此不显示历史加载态）。 */
  isFresh(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.freshSessions.has(sessionId))
  }

  /** 是否还有开场白自动发送资格（只查看，不领取）。 */
  hasAutoStart(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.autoStartPending.has(sessionId))
  }

  /**
   * 领取开场白自动发送资格：有就返回 true 并移除。每个本地新建会话只有一次，领取与发送放在同一处，
   * 离开再回来、多个入口同时挂载都不会重复发送。
   */
  consumeAutoStart(sessionId: string): boolean {
    return this.autoStartPending.delete(sessionId)
  }

  /** 计划实时揭示计数：只由真正实时完成的根 update_plan 递增（见 session-effects）。 */
  bumpPlanReveal(sessionId: string): void {
    this.planRevealRevisions.set(sessionId, (this.planRevealRevisions.get(sessionId) ?? 0) + 1)
    this.notify()
  }

  planRevealRevision(sessionId: string): number {
    return this.planRevealRevisions.get(sessionId) ?? 0
  }

  /** 换身份：旧身份的实例、保留区与状态订阅全部作废（Hub 侧由调用方 disposeAll）。 */
  reset(): void {
    this.generation += 1
    for (const entry of this.entries.values()) entry.cleanupEffects()
    this.entries.clear()
    this.snapshots.clear()
    this.retained.clear()
    for (const unwatch of this.statusWatches.values()) unwatch()
    this.statusWatches.clear()
    this.freshSessions.clear()
    this.autoStartPending.clear()
    this.planRevealRevisions.clear()
    this.staticSessions.clear()
    this.notify()
  }
}

export const sessionRegistry = new SessionRegistry()
