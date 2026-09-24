/**
 * 会话列表与会话详情的 React Query 缓存（内置 Web 唯一来源）。
 *
 * - 详情：`queryKeys.sessions.detail(id)`，缓存里是 `GET /api/sessions/:id` 的原样响应。进入会话时
 *   AgentSession 的 bootstrap 也走这里（`fetchSessionDetailForHub`），与页面共用一次请求。
 * - 列表：侧栏分页（home-sidebar）、移动抽屉（mobile-drawer）、分组子会话（chat-groups sessions）
 *   仍由各自页面分页查询；这里只负责按事件就地改写已加载的行，不回拉。
 *
 * socket 事件（Hub 级 runStarted / runEnded / runError / sessionUpdated、session:created）直接写缓存，
 * 不再维护一份 zustand 里的全量会话列表。
 */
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

/** 进入会话时复用多新的详情：路由刚取过的一份不再重复请求，更旧的重新取。 */
const BOOTSTRAP_DETAIL_REUSE_MS = 5_000

/**
 * 取一次详情。请求期间到达的会话事件（改名、状态……）比这份响应新：把它们写入的字段叠回响应上，
 * 否则事件之前发出、之后才返回的详情会把新值盖回去（列表页由 reconcileSidebarSessionPage 处理同一问题）。
 */
async function fetchDetail(sessionId: string, signal?: AbortSignal): Promise<SessionDetail> {
  const startedAtRevision = sessionEventRevision
  const detail = await sessionsApi.getSession(sessionId, signal ? { signal } : undefined)
  return applyEventsSince(detail, startedAtRevision)
}

/** 会话详情（订阅）。sessionId 为空时不请求。 */
export function useSessionDetail(sessionId: string | null | undefined): SessionDetail | undefined {
  const { data } = useQuery({
    queryKey: queryKeys.sessions.detail(sessionId),
    queryFn: ({ signal }) => fetchDetail(sessionId as string, signal),
    // 静态会话（分享页、开发调试页）没有服务端详情
    enabled: Boolean(sessionId) && !sessionRegistry.isStatic(sessionId),
    retry: false,
  })
  return data
}

/** 读缓存里的详情，不发请求。 */
export function getCachedSessionDetail(sessionId: string | null | undefined): SessionDetail | undefined {
  if (!sessionId) return undefined
  return getSessionQueryClient()?.getQueryData<SessionDetail>(queryKeys.sessions.detail(sessionId))
}

/** 取详情：有足够新的缓存直接用，否则请求一次（并发调用共用同一个在途请求）。 */
export async function fetchSessionDetail(
  sessionId: string,
  options: { maxAgeMs?: number } = {},
): Promise<SessionDetail> {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return fetchDetail(sessionId)
  return queryClient.fetchQuery({
    queryKey: queryKeys.sessions.detail(sessionId),
    queryFn: ({ signal }) => fetchDetail(sessionId, signal),
    staleTime: options.maxAgeMs ?? 0,
    retry: false,
  })
}

/** SessionHub 的详情取数：进入会话可复用刚取过的一份，重连补数必须取最新。 */
export function fetchSessionDetailForHub(sessionId: string, options: { fresh: boolean }) {
  return fetchSessionDetail(sessionId, { maxAgeMs: options.fresh ? 0 : BOOTSTRAP_DETAIL_REUSE_MS })
}

/** 在已加载的列表页或详情里找一个会话（任务通知的标题、侧栏兜底）。 */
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

/**
 * 写入一份已知的会话对象（新建会话的响应、`session:created` 载荷、页面自己取到的详情）。
 * 缓存里还没有详情时，按「已过期」写入：界面立即可用，挂载的详情查询仍会补一次完整详情。
 */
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

/** 事件到达的先后：列表页请求早于事件、晚于事件返回时，保留事件写入的字段。 */
let sessionEventRevision = 0
const sessionEventRevisions = new Map<string, number>()
/** 每个会话最近几次事件写入的字段（按事件先后），给在途的详情请求叠回去。 */
const eventPatches = new Map<string, Array<{ revision: number; patch: Partial<SessionInfo> }>>()
const EVENT_PATCHES_PER_SESSION = 16

function markSessionEvent(sessionId: string) {
  sessionEventRevisions.set(sessionId, ++sessionEventRevision)
}

function rememberEventPatch(sessionId: string, patch: Partial<SessionInfo>) {
  const entries = [...(eventPatches.get(sessionId) ?? []), { revision: sessionEventRevision, patch }]
  eventPatches.set(sessionId, entries.slice(-EVENT_PATCHES_PER_SESSION))
}

/** Update loaded rows without changing the server's created_at pagination order. */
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
  // 保持原来的新鲜度：局部改写不能把一份不完整的种子变成「新鲜的完整详情」。
  queryClient.setQueryData<SessionDetail>(key, { ...state.data, ...patch }, { updatedAt: state.dataUpdatedAt })
}

/** 会话字段在服务端变了（事件或本地操作成功）：就地改写详情与已加载的列表行，不回拉。 */
export function patchSessionCaches(sessionId: string, patch: Partial<SessionInfo>): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  markSessionEvent(sessionId)
  const next = patch.updated_at || !changesListTime(sessionId, patch)
    ? patch
    : { ...patch, updated_at: new Date().toISOString() }
  rememberEventPatch(sessionId, next)
  patchDetail(queryClient, sessionId, next)
  if ("chat_group_id" in patch) {
    // 分组成员变化：行要离开旧分组、进入新分组，已加载的分页无法就地移动。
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
    (patch.model !== undefined && patch.model !== current.model) ||
    (patch.bound_skill_id !== undefined && patch.bound_skill_id !== current.bound_skill_id)
  )
}

/** 请求开始之后到达的会话事件写入的字段，按事件先后叠到响应上（详情与列表页共用）。 */
function applyEventsSince<T extends SessionInfo>(item: T, startedAtRevision: number): T {
  const newer = (eventPatches.get(item.id) ?? []).filter((entry) => entry.revision > startedAtRevision)
  return newer.length === 0 ? item : (Object.assign({}, item, ...newer.map((entry) => entry.patch)) as T)
}

/**
 * 列表页请求期间收到的事件优先：页面晚到时把请求开始后到达的事件（状态、标题、工作目录、时间）叠回去。
 * 用事件本身记录的字段，不依赖这个会话有没有详情缓存。
 */
export async function reconcileSidebarSessionPage(
  pageRequest: Promise<PaginatedSessionsResult>,
): Promise<PaginatedSessionsResult> {
  const startedAtRevision = sessionEventRevision
  const page = await pageRequest
  return { ...page, items: page.items.map((item) => applyEventsSince(item, startedAtRevision)) }
}

export function invalidateSessionLists(): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  for (const queryKey of LIST_PREFIXES) void queryClient.invalidateQueries({ queryKey })
}

/**
 * 连接（重新）建立时补拉连接窗口内可能漏掉的新会话：只刷新在这之前已经取完的列表；正在请求中的
 * 列表不打断（它的结果本来就不早于这次连接），避免冷启动时同一份列表请求两次。
 */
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

/** 分组会话发生变化时，同时刷新分组列表、详情和成员列表。 */
export function invalidateChatGroupQueries(groupId?: string): void {
  const queryClient = getSessionQueryClient()
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.list(), exact: true })
  if (groupId) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.detail(groupId) })
    void queryClient.invalidateQueries({ queryKey: queryKeys.chatGroups.sessions(groupId) })
  }
}

/** 创建广播可能先于 POST 响应；同一会话的本地登记不应再失效一次侧栏。 */
const createdSessionsRefreshedByEvent = new Set<string>()

export function rememberCreatedSessionListRefresh(sessionId: string): void {
  createdSessionsRefreshedByEvent.add(sessionId)
  if (createdSessionsRefreshedByEvent.size > 64) {
    createdSessionsRefreshedByEvent.delete(createdSessionsRefreshedByEvent.values().next().value!)
  }
}

/**
 * 本地刚创建（或刚从服务端读到）的会话：写进详情缓存；本地新建的会话让侧栏知道。
 * 集中在这里失效，而不是让每个创建入口各自记得调用（PR #1769）。
 */
export function registerSessionInCaches(session: SessionInfo, options: { fresh: boolean }): void {
  const refreshedByEvent = createdSessionsRefreshedByEvent.delete(session.id)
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
  await sessionsApi.deleteSession(sessionId, options)
  removeSessionFromCaches(sessionId)
  invalidateSessionLists()
  // 删除分组会话还会改变分组计数；列表查询没有 session 前缀，单独失效。
  invalidateChatGroupQueries()
}

export async function pinSessionEverywhere(sessionId: string, pinned: boolean): Promise<void> {
  const updated = await sessionsApi.pinSession(sessionId, pinned)
  patchSessionCaches(sessionId, { is_pinned: updated.is_pinned, pinned_at: updated.pinned_at })
  invalidateSessionLists()
}

/** 页面自己取到的会话对象（替代旧 session-store.upsertSession）：写详情缓存，第一次见到时让侧栏知道。 */
export function upsertKnownSession(session: SessionInfo): void {
  const alreadyKnown = findCachedSession(session.id) !== undefined
  upsertSessionDetail(session)
  if (!alreadyKnown) invalidateHomeSidebarSessions()
}
