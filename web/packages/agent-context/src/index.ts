/** A complete fact, with an application-owned stable source identity. */
export interface ContextSource {
  id: string
  label: string
  content: string
  updateFormat?: 'snapshot' | 'diff'
  action?: 'remove' | 'restore'
  data?: Record<string, unknown> | null
}

/** Persist this JSON value together with the durable input. Empty sources are frozen too. */
export interface ContextBatch<Cursor = unknown> {
  scope: string
  sources: ContextSource[]
  changes?: { after: Cursor; through: Cursor }
}

export interface CollectOptions<Cursor> {
  changes?: {
    after: Cursor
    /** The application owns storage, authorization, summary and the inclusive upper cursor. */
    read: (after: Cursor) => { through: Cursor; source?: ContextSource } | Promise<{ through: Cursor; source?: ContextSource }>
  }
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }

export function snapshotContextBatch<C>(batch: ContextBatch<C>): ContextBatch<C> {
  const snapshot = clone(batch)
  if (!snapshot.scope || !Array.isArray(snapshot.sources)) throw new Error('Context batch needs a scope and sources')
  const ids = new Set<string>()
  for (const source of snapshot.sources) {
    if (!source.id || !source.label || typeof source.content !== 'string' || ids.has(source.id)) throw new Error('Context sources need unique IDs, labels and text')
    ids.add(source.id)
  }
  return snapshot
}

type Entry = { source?: ContextSource; read?: () => ContextSource | Promise<ContextSource> }

/** In-memory current facts only. Recording and observing never starts an agent. */
export class ContextRegistry {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  private revision = 0
  constructor(readonly scope: string) {
    if (!scope) throw new Error('Context registry needs a scope')
  }

  /** A detached synchronous view of published facts; dynamic readers run only in collect. */
  getSnapshot = (): ContextSource[] => clone([...this.entries.values()].flatMap(entry => entry.source ? [entry.source] : []))
  getRevision = (): number => this.revision
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private changed() { this.revision++; for (const listener of this.listeners) listener() }

  set(source: ContextSource): void {
    const prior = this.entries.get(source.id)?.source
    const next = clone(source)
    if (prior?.action === 'remove' && next.action !== 'remove') next.action = 'restore'
    // Keep restore intent until another explicit removal. It is idempotent at BA.
    if (prior?.action === 'restore' && next.action === undefined) next.action = 'restore'
    if (next.action === 'restore' && next.updateFormat === undefined) next.updateFormat = 'snapshot'
    if (JSON.stringify(prior) === JSON.stringify(next)) return
    const entry = this.entries.get(source.id)
    if (entry) entry.source = next
    else this.entries.set(source.id, { source: next })
    this.changed()
  }

  remove(id: string, label: string): void {
    if (this.entries.get(id)?.source?.action === 'remove') return
    this.entries.set(id, { source: { id, label, content: '', action: 'remove' } })
    this.changed()
  }

  /** Cleanup only removes this registration, never a newer registration with the same ID. */
  register(id: string, read: () => ContextSource | Promise<ContextSource>): () => void {
    const prior = this.entries.get(id)?.source
    const entry: Entry = { source: prior, read }
    this.entries.set(id, entry)
    this.changed()
    return () => {
      if (this.entries.get(id) === entry) this.remove(id, entry.source?.label ?? id)
    }
  }

  async collect<C = unknown>(options: CollectOptions<C> = {}): Promise<ContextBatch<C>> {
    const after = options.changes ? clone(options.changes.after) : undefined
    const readChanges = options.changes?.read
    // Capture published values and reader membership before any asynchronous work.
    const entries = [...this.entries.entries()].map(([id, entry]) => ({ id, entry, source: entry.source ? clone(entry.source) : undefined, read: entry.read }))
    const sources = await Promise.all(entries.map(async ({ id, source, read }) => {
      if (!read) return source!
      const value = read()
      const next = typeof (value as Promise<ContextSource>).then === 'function' ? clone(await value) : clone(value as ContextSource)
      if (next.id !== id) throw new Error(`Context reader changed its source ID: ${id}`)
      if (next.action !== 'remove' && (source?.action === 'remove' || source?.action === 'restore')) next.action = 'restore'
      if (next.action === 'restore' && next.updateFormat === undefined) next.updateFormat = 'snapshot'
      return next
    }))
    const value = readChanges ? readChanges(clone(after!)) : undefined
    const changes = value && (typeof (value as Promise<unknown>).then === 'function' ? clone(await value) : clone(value as { through: C; source?: ContextSource }))
    if (changes?.source) sources.push(changes.source)
    return snapshotContextBatch({ scope: this.scope, sources, ...(changes ? { changes: { after: after!, through: changes.through } } : {}) })
  }
}
