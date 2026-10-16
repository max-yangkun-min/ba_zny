import type { AgentSession, BladeClient } from "@blade-hq/agent-client"
import { installSessionEffects } from "./session-effects"

const RETAINED_SESSION_LIMIT = 3
const RELEASE_DELAY_MS = 1_000

interface Entry {
  session: AgentSession
  bootstrapping: boolean
  error: Error | null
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
  private readonly retained = new Map<string, () => void>()
  private readonly statusWatches = new Map<string, () => void>()
  private readonly freshSessions = new Set<string>()
  private readonly autoStartPending = new Set<string>()
  private readonly planRevealRevisions = new Map<string, number>()
  private readonly staticSessions = new Set<string>()
  private generation = 0

  private bootstrapErrorHandler: ((sessionId: string, error: unknown) => void) | null = null

  onBootstrapError(handler: ((sessionId: string, error: unknown) => void) | null): void {
    this.bootstrapErrorHandler = handler
  }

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

  acquire(sessionId: string, options: { delayRelease?: boolean } = {}): () => void {
    return this.hold(sessionId, options).release
  }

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
      const ready = Promise.reject(new Error("SessionRegistry 尚未绑定 BladeClient"))
      ready.catch(() => undefined)
      return { ready, release: () => undefined }
    }
    const generation = this.generation
    let released = false
    let acquired: AgentSession | null = null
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

  watchStatus(sessionId: string): void {
    if (!this.client || this.statusWatches.has(sessionId) || this.retained.has(sessionId)) return
    this.statusWatches.set(sessionId, this.client.hub.watchStatus(sessionId))
  }

  markFresh(sessionId: string): void {
    this.freshSessions.add(sessionId)
    this.autoStartPending.add(sessionId)
    this.notify()
  }

  isFresh(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.freshSessions.has(sessionId))
  }

  hasAutoStart(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.autoStartPending.has(sessionId))
  }

  consumeAutoStart(sessionId: string): boolean {
    return this.autoStartPending.delete(sessionId)
  }

  bumpPlanReveal(sessionId: string): void {
    this.planRevealRevisions.set(sessionId, (this.planRevealRevisions.get(sessionId) ?? 0) + 1)
    this.notify()
  }

  planRevealRevision(sessionId: string): number {
    return this.planRevealRevisions.get(sessionId) ?? 0
  }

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
