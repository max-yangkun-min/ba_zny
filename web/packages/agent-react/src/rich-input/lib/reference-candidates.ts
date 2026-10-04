import type { FileEntry } from "@blade-hq/agent-client"
import type { KbSuggestionItem } from "../extensions/kb-mention"
import type { TopicAssetSuggestionError, TopicAssetSuggestionItem } from "../extensions/topic-asset-mention"
import { KB_SUGGESTION_TIMEOUT_MS } from "./kb-suggestions"

export interface ReferenceCandidateGroups {
  kbs: KbSuggestionItem[]
  topics: Array<TopicAssetSuggestionItem | TopicAssetSuggestionError>
  files: FileEntry[]
}
export type ReferenceCandidateItem = ReferenceCandidateGroups[keyof ReferenceCandidateGroups][number]
export interface ReferenceCandidateSnapshot {
  groups: ReferenceCandidateGroups
  items: ReferenceCandidateItem[]
  loading: Record<keyof ReferenceCandidateGroups, boolean>
  errors: Partial<Record<keyof ReferenceCandidateGroups, unknown>>
}
export interface ReferenceCandidateSources {
  kbs: (query: string) => Promise<ReferenceCandidateGroups["kbs"]>
  topics: (query: string) => Promise<ReferenceCandidateGroups["topics"]>
  files: (query: string) => Promise<ReferenceCandidateGroups["files"]>
}

/** Fixed @ sources only. Hosts own data access and the menu owns rendering. */
export function createReferenceCandidateController(
  getScope: () => readonly unknown[],
  sources: ReferenceCandidateSources,
  timeoutMs = KB_SUGGESTION_TIMEOUT_MS,
) {
  const requests = new WeakMap<ReferenceCandidateItem[], Request>()
  interface Request {
    scope: readonly unknown[]
    snapshot: ReferenceCandidateSnapshot
    listener?: (snapshot: ReferenceCandidateSnapshot) => void
    finish: () => void
  }
  let current: Request | undefined
  const isCurrent = (request: Request) => {
    const scope = getScope()
    return current === request && request.scope.length === scope.length &&
      request.scope.every((part, index) => Object.is(part, scope[index]))
  }
  const cancel = () => {
    const previous = current
    current = undefined
    previous?.finish()
    previous?.listener?.({
      groups: { kbs: [], topics: [], files: [] }, items: [],
      loading: { kbs: false, topics: false, files: false }, errors: {},
    })
    if (previous) previous.listener = undefined
  }
  return {
    cancel,
    query(query: string): Promise<ReferenceCandidateItem[]> {
      cancel()
      const snapshot: ReferenceCandidateSnapshot = {
        groups: { kbs: [], topics: [], files: [] }, items: [],
        loading: { kbs: true, topics: true, files: true }, errors: {},
      }
      let resolve!: (items: ReferenceCandidateItem[]) => void
      let finished = false
      const result = new Promise<ReferenceCandidateItem[]>((done) => { resolve = done })
      const request: Request = {
        scope: [...getScope()], snapshot,
        finish: () => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          const items = isCurrent(request) ? snapshot.items : []
          requests.set(items, request)
          resolve(items)
        },
      }
      current = request
      const timer = setTimeout(request.finish, timeoutMs)
      const publish = () => {
        if (!isCurrent(request)) return
        snapshot.items = [...snapshot.groups.kbs, ...snapshot.groups.topics, ...snapshot.groups.files]
        request.listener?.(snapshot)
        if (!Object.values(snapshot.loading).some(Boolean)) request.finish()
      }
      // Start together; a rejected (or synchronous-throwing) source cannot stop its peers.
      for (const key of ["kbs", "topics", "files"] as const) {
        void Promise.resolve().then(async (): Promise<ReferenceCandidateItem[]> => isCurrent(request) ? sources[key](query) : []).then((items) => {
          if (!isCurrent(request)) return
          Object.assign(snapshot.groups, { [key]: items })
          snapshot.loading[key] = false
          publish()
        }, (error: unknown) => {
          if (!isCurrent(request)) return
          snapshot.errors[key] = error
          snapshot.loading[key] = false
          publish()
        })
      }
      return result
    },
    /** Bind by result identity, never by label/query: closing and reopening @ is a new request. */
    observe(items: ReferenceCandidateItem[], listener: (snapshot: ReferenceCandidateSnapshot) => void) {
      const request = requests.get(items)
      if (!request || !isCurrent(request)) {
        listener({ groups: { kbs: [], topics: [], files: [] }, items: [],
          loading: { kbs: false, topics: false, files: false }, errors: {} })
        return
      }
      request.listener = listener
      // Also catches a source that resolved between items() returning and render.onStart.
      listener(request.snapshot)
    },
  }
}
