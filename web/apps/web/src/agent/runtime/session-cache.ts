import type { InfiniteData, QueryClient } from "@tanstack/react-query"
import { useQuery } from "@tanstack/react-query"
import { BladeApiError, type PaginatedSessionsResult, type SessionDetail } from "@blade-hq/agent-client"
import { queryKeys } from "@/lib/query-keys"
import * as sessionsApi from "../api/sessions"
import type { SessionInfo } from "../schemas/session"
import { sessionRegistry } from "./session-registry"

export function getSessionQueryClient(): QueryClient | undefined {
  return (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
}

const BOOTSTRAP_DETAIL_REUSE_MS = 5_000

async function fetchDetail(
  sessionId: string,
  queryClient: QueryClient | undefined,
  options: { signal?: AbortSignal; cache?: boolean } = {},
): Promise<SessionDetail> {
  const scope = queryClient && getScope(queryClient)
  const startedAtRevision = scope?.revision ?? 0
  let detail: SessionDetail
  try {
    detail = await sessionsApi.getSession(sessionId, options.signal ? { signal: options.signal } : undefined)
  } catch (error) {
    assertActiveClient(queryClient)
    throw error
  }
  assertActiveClient(queryClient)
  if (scope && wasRemovedSince(scope, sessionId, startedAtRevision)) {
    throw new DOMException("Session was removed", "AbortError")
  }
  const merged = applyEventsSince(detail, scope, startedAtRevision)
  if (options.cache) upsertSessionDetail(merged, { complete: true })
  return merged
}

export function useSessionDetail(sessionId: string | null | undefined): SessionDetail | undefined {
  const { data } = useQuery({
    queryKey: queryKeys.sessions.detail(sessionId),
    queryFn: ({ client, signal }) => fetchDetail(sessionId as string, client, { signal }),
    enabled: Boolean(sessionId) && !sessionRegistry.isStatic(sessionId),
    retry: false,
  })
  return data
}

export function getCachedSessionDetail(sessionId: string | null | undefined): SessionDetail | undefined {
  if (!sessionId) return undefined
  return getSessionQueryClient()?.getQueryData<SessionDetail>(queryKeys.sessions.detail(sessionId))
}

export async function fetchSessionDetail(
  sessionId: string,
  options: { maxAgeMs?: number } = {},
): Promise<SessionDetail> {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return fetchDetail(sessionId, queryClient)
  return queryClient.fetchQuery({
    queryKey: queryKeys.sessions.detail(sessionId),
    queryFn: ({ signal }) => fetchDetail(sessionId, queryClient, { signal }),
    staleTime: options.maxAgeMs ?? 0,
    retry: false,
  })
}

export async function fetchSessionDetailForHub(sessionId: string, options: { fresh: boolean }) {
  if (!options.fresh) return fetchSessionDetail(sessionId, { maxAgeMs: BOOTSTRAP_DETAIL_REUSE_MS })
  // fetchQuery can reuse a request started before replay, even with staleTime=0.
  return fetchDetail(sessionId, getSessionQueryClient(), { cache: true })
}

export function findCachedSession(sessionId: string | null | undefined): SessionInfo | undefined {
  if (!sessionId) return undefined
  const detail = getCachedSessionDetail(sessionId)
  if (detail) return detail
  const queryClient = getSessionQueryClient()
  if (!queryClient) return undefined
  for (const prefix of LIST_PREFIXES) {
    for (const [, data] of queryClient.getQueriesData<InfiniteData<PaginatedSessionsResult>>({ queryKey: prefix })) {
      const found = data?.pages?.flatMap((page) => page.items ?? []).find((item) => item.id === sessionId)
      if (found) return found
    }
  }
  return undefined
}

export function upsertSessionDetail(session: SessionInfo, options: { complete?: boolean } = {}): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  const key = queryKeys.sessions.detail(session.id)
  const state = queryClient.getQueryState<SessionDetail>(key)
  if (options.complete) {
    queryClient.setQueryData<SessionDetail>(key, (previous) => ({ ...previous, ...session }) as SessionDetail)
    return
  }
  queryClient.setQueryData<SessionDetail>(
    key,
    (previous) => ({ ...previous, ...session }) as SessionDetail,
    { updatedAt: state?.data ? state.dataUpdatedAt : 0 },
  )
}

const LIST_PREFIXES = [
  queryKeys.sessions.homeSidebar(),
  queryKeys.sessions.mobileDrawer(),
  queryKeys.chatGroups.sessionsAll(),
] as const

type SessionFields = Map<keyof SessionInfo, { revision: number; value: unknown }>
type ScopeState = {
  revision: number
  fields: Map<string, SessionFields>
  removed: Map<string, number>
  createdSessionsRefreshedByEvent: Set<string>
}

const scopes = new WeakMap<QueryClient, ScopeState>()

function getScope(queryClient: QueryClient): ScopeState {
  let scope = scopes.get(queryClient)
  if (!scope) {
    scope = { revision: 0, fields: new Map(), removed: new Map(), createdSessionsRefreshedByEvent: new Set() }
    scopes.set(queryClient, scope)
  }
  return scope
}

function assertActiveClient(queryClient: QueryClient | undefined) {
  if (getSessionQueryClient() !== queryClient) {
    throw new DOMException("Session identity changed", "AbortError")
  }
}

function wasRemovedSince(scope: ScopeState, sessionId: string, startedAtRevision: number): boolean {
  return (scope.removed.get(sessionId) ?? 0) > startedAtRevision
}

function rememberEventPatch(scope: ScopeState, sessionId: string, patch: Partial<SessionInfo>) {
  let fields = scope.fields.get(sessionId)
  if (!fields) {
    fields = new Map()
    scope.fields.set(sessionId, fields)
  }
  const revision = ++scope.revision
  for (const field of Object.keys(patch) as Array<keyof SessionInfo>) {
    fields.set(field, { revision, value: patch[field] })
  }
}

function patchListRows(queryClient: QueryClient, sessionId: string, patch: Partial<SessionInfo>) {
  const update = (data: InfiniteData<PaginatedSessionsResult> | undefined) => {
    if (!data?.pages) return data
    let changed = false
    const pages = data.pages.map((page) => {
      const index = page.items.findIndex((item) => item.id === sessionId)
      if (index < 0) return page
      changed = true
      const items = [...page.items]
      items[index] = { ...items[index], ...patch }
      return { ...page, items }
    })
    return changed ? { ...data, pages } : data
  }
  for (const queryKey of LIST_PREFIXES) {
    queryClient.setQueriesData<InfiniteData<PaginatedSessionsResult>>({ queryKey }, update)
  }
}

function patchDetail(queryClient: QueryClient, sessionId: string, patch: Partial<SessionInfo>) {
  const key = queryKeys.sessions.detail(sessionId)
  const state = queryClient.getQueryState<SessionDetail>(key)
  if (!state?.data) return
  queryClient.setQueryData<SessionDetail>(key, { ...state.data, ...patch }, { updatedAt: state.dataUpdatedAt })
}

export function patchSessionCaches(sessionId: string, patch: Partial<SessionInfo>): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  const next = patch.updated_at || !changesListTime(sessionId, patch)
    ? patch
    : { ...patch, updated_at: new Date().toISOString() }
  rememberEventPatch(getScope(queryClient), sessionId, next)
  patchDetail(queryClient, sessionId, next)
  if ("chat_group_id" in patch) {
    invalidateSessionLists()
    return
  }
  patchListRows(queryClient, sessionId, next)
}

function changesListTime(sessionId: string, patch: Partial<SessionInfo>): boolean {
  const current = findCachedSession(sessionId)
  if (!current) return false
  return (
    (patch.status !== undefined && patch.status !== current.status) ||
    (patch.intent !== undefined && patch.intent !== current.intent) ||
    (patch.workspace_path !== undefined && patch.workspace_path !== current.workspace_path) ||
    (patch.model !== undefined && patch.model !== current.model)
  )
}

function applyEventsSince<T extends SessionInfo>(item: T, scope: ScopeState | undefined, startedAtRevision: number): T {
  const fields = scope?.fields.get(item.id)
  if (!fields) return item
  let patch: Record<string, unknown> | undefined
  for (const [field, { revision, value }] of fields) {
    if (revision <= startedAtRevision) continue
    patch ??= {}
    patch[field] = value
  }
  return patch ? { ...item, ...patch } : item
}

export async function reconcileSidebarSessionPage(
  pageRequest: Promise<PaginatedSessionsResult>,
): Promise<PaginatedSessionsResult> {
  const queryClient = getSessionQueryClient()
  const scope = queryClient && getScope(queryClient)
  const startedAtRevision = scope?.revision ?? 0
  const page = await pageRequest
  assertActiveClient(queryClient)
  if (!scope) return page
  return {
    ...page,
    items: page.items
      .filter((item) => !wasRemovedSince(scope, item.id, startedAtRevision))
      .map((item) => applyEventsSince(item, scope, startedAtRevision)),
  }
}

export function invalidateSessionLists(): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  for (const queryKey of LIST_PREFIXES) void queryClient.invalidateQueries({ queryKey })
}

export function refreshSessionListsFetchedBefore(timestamp: number): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  for (const queryKey of LIST_PREFIXES) {
    void queryClient.invalidateQueries({
      queryKey,
      predicate: (query) =>
        query.state.fetchStatus !== "fetching" &&
        query.state.dataUpdatedAt > 0 &&
        query.state.dataUpdatedAt < timestamp,
    })
  }
}

export function invalidateHomeSidebarSessions(): void {
  void getSessionQueryClient()?.invalidateQueries({ queryKey: queryKeys.sessions.homeSidebar() })
}

export function invalidateChatGroupQueries(groupId?: string): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.list(), exact: true })
  if (groupId) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.detail(groupId) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.sessions(groupId) })
  }
}

export function rememberCreatedSessionListRefresh(sessionId: string): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  const { createdSessionsRefreshedByEvent } = getScope(queryClient)
  createdSessionsRefreshedByEvent.add(sessionId)
  if (createdSessionsRefreshedByEvent.size > 64) {
    createdSessionsRefreshedByEvent.delete(createdSessionsRefreshedByEvent.values().next().value!)
  }
}

export function registerSessionInCaches(session: SessionInfo, options: { fresh: boolean }): void {
  const queryClient = getSessionQueryClient()
  const refreshedByEvent = queryClient && getScope(queryClient).createdSessionsRefreshedByEvent.delete(session.id)
  upsertSessionDetail(session)
  if (options.fresh && !refreshedByEvent) invalidateHomeSidebarSessions()
}

export function isSessionAccessRevoked(error: unknown): boolean {
  if (error instanceof BladeApiError) return error.status === 403 || error.status === 404
  if (error instanceof Error) return error.message.includes("API 403") || error.message.includes("API 404")
  return false
}

export function removeSessionFromCaches(sessionId: string): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  const scope = getScope(queryClient)
  scope.removed.set(sessionId, ++scope.revision)
  scope.fields.delete(sessionId)
  queryClient.removeQueries({ queryKey: queryKeys.sessions.detail(sessionId), exact: true })
  const drop = (data: InfiniteData<PaginatedSessionsResult> | undefined) => {
    if (!data?.pages) return data
    return {
      ...data,
      pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== sessionId) })),
    }
  }
  for (const queryKey of LIST_PREFIXES) {
    queryClient.setQueriesData<InfiniteData<PaginatedSessionsResult>>({ queryKey }, drop)
  }
}

export async function deleteSessionEverywhere(
  sessionId: string,
  options?: { deleteWorkspace?: boolean },
): Promise<void> {
  const queryClient = getSessionQueryClient()
  await sessionsApi.deleteSession(sessionId, options)
  if (getSessionQueryClient() !== queryClient) return
  removeSessionFromCaches(sessionId)
  invalidateSessionLists()
  invalidateChatGroupQueries()
}

export async function pinSessionEverywhere(sessionId: string, pinned: boolean): Promise<void> {
  const queryClient = getSessionQueryClient()
  const scope = queryClient && getScope(queryClient)
  const startedAtRevision = scope?.revision ?? 0
  const updated = await sessionsApi.pinSession(sessionId, pinned)
  if (getSessionQueryClient() !== queryClient || (scope && wasRemovedSince(scope, sessionId, startedAtRevision))) return
  patchSessionCaches(sessionId, { is_pinned: updated.is_pinned, pinned_at: updated.pinned_at })
  invalidateSessionLists()
}

export function upsertKnownSession(session: SessionInfo): void {
  const alreadyKnown = findCachedSession(session.id) !== undefined
  upsertSessionDetail(session)
  if (!alreadyKnown) invalidateHomeSidebarSessions()
}
