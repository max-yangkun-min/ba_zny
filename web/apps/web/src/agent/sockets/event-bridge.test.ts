import { type BladeClient, type PaginatedSessionsResult, SessionHub } from "@blade-hq/agent-client/internal"
import { type InfiniteData, QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as sessionsApi from "../api/sessions"
import { registerCreatedSession } from "../runtime/session-actions"
import { fetchSessionDetail } from "../runtime/session-cache"
import type { SessionInfo } from "../schemas/session"
import { AppEventRouter } from "./event-bridge"

/** 真实 SessionHub + 假 socket：连接状态与 Hub 级事件由 Hub 转给产品事件路由。 */
function fakeClient() {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket = {
    active: false,
    connected: false,
    id: "socket-1",
    io: { on: vi.fn() },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    }),
    off: vi.fn(),
    emit: vi.fn(),
    // 连接由用例手动 fire("connect") 触发，便于控制首次连接与重连
    connect: vi.fn(),
    disconnect: vi.fn(),
    timeout: vi.fn(() => ({
      emit: (_event: string, _payload: unknown, callback: (error: Error | null, response: unknown) => void) => {
        callback(null, { ok: true, is_running: false })
      },
    })),
  }
  const client = {
    options: { token: "test-token" },
    socket: () => socket,
  } as unknown as BladeClient
  ;(client as { hub: SessionHub }).hub = new SessionHub(client)
  const fire = (event: string, ...args: unknown[]) => {
    for (const handler of handlers.get(event) ?? []) handler(...args)
  }
  return { client, socket, fire }
}

function session(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    id: "session-1",
    intent: "",
    status: "created",
    created_at: "2026-09-22T00:00:00Z",
    updated_at: "2026-09-22T00:00:00Z",
    ...overrides,
  }
}

type Pages = InfiniteData<PaginatedSessionsResult>

function pages(items: SessionInfo[]): Pages {
  return { pages: [{ items, total: items.length, limit: 20, offset: 0 }], pageParams: [0] }
}

const sidebarKey = ["sessions", "home-sidebar", "user-1"]
const drawerKey = ["sessions", "mobile-drawer", "user-1"]
const groupKey = ["chat-groups", "sessions", "group-1", "sidebar"]
const detailKey = (sessionId: string) => ["sessions", sessionId, "detail"]
const listIds = (key: unknown[]) =>
  queryClient.getQueryData<Pages>(key)?.pages.flatMap((page) => page.items.map((item) => item.id))

let queryClient: QueryClient
let previousQueryClient: unknown
let routers: AppEventRouter[] = []

function build(client: BladeClient) {
  const router = new AppEventRouter(client)
  routers.push(router)
  return router
}

beforeEach(() => {
  const global = globalThis as { __agentQueryClient?: unknown }
  previousQueryClient = global.__agentQueryClient
  queryClient = new QueryClient()
  global.__agentQueryClient = queryClient
})

afterEach(() => {
  for (const router of routers) router.destroy()
  routers = []
  ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = previousQueryClient
  vi.restoreAllMocks()
})

describe("会话列表同步", () => {
  it("回放结束的元数据事件与 chat:end 直接写缓存，不回拉详情", async () => {
    const sessionId = "session-replay-finish"
    const getSession = vi.spyOn(sessionsApi, "getSession")
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    queryClient.setQueryData(
      detailKey(sessionId),
      session({ id: sessionId, status: "running", replay_state: { status: "replay" } }),
    )
    queryClient.setQueryData(sidebarKey, pages([session({ id: sessionId, status: "running" })]))
    const { client, fire } = fakeClient()
    build(client)

    fire("session:updated", { session_id: sessionId, replay_state: { status: "autonomous" }, followed_by_chat_end: true })
    fire("chat:end", { session_id: sessionId, status: "completed", replayed: true })
    await Promise.resolve()

    expect(queryClient.getQueryData<SessionInfo>(detailKey(sessionId))).toMatchObject({
      status: "completed",
      replay_state: { status: "autonomous" },
    })
    expect(queryClient.getQueryData<Pages>(sidebarKey)?.pages[0].items[0].status).toBe("completed")
    expect(getSession).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it("元数据事件就地改写已挂载的详情查询，不回拉也不失效", () => {
    const sessionId = "session-detail-shared"
    const getSession = vi.spyOn(sessionsApi, "getSession")
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    queryClient.setQueryData(detailKey(sessionId), session({ id: sessionId, intent: "旧标题" }))
    const { client, fire } = fakeClient()
    build(client)

    fire("session:updated", { session_id: sessionId, intent: "新标题" })

    expect(queryClient.getQueryData<SessionInfo>(detailKey(sessionId))?.intent).toBe("新标题")
    expect(getSession).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it("事件之前发出的详情请求晚到时，不把事件写入的新值盖回去", async () => {
    const sessionId = "session-detail-race"
    const oldDetail = session({ id: sessionId, intent: "旧标题" })
    queryClient.setQueryData(detailKey(sessionId), oldDetail)
    let resolveOld!: (value: SessionInfo) => void
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockReturnValue(new Promise((resolve) => { resolveOld = resolve as (value: SessionInfo) => void }) as never)
    const olderQuery = fetchSessionDetail(sessionId)
    const { client, fire } = fakeClient()
    build(client)

    fire("session:updated", { session_id: sessionId, intent: "新标题" })
    resolveOld(oldDetail)
    await olderQuery

    expect(queryClient.getQueryData<SessionInfo>(detailKey(sessionId))?.intent).toBe("新标题")
    getSession.mockRestore()
  })

  it("聊天会话页连接只失效分页缓存，不额外拉取全量会话", () => {
    const listSessions = vi.spyOn(sessionsApi, "listSessions")
    // 列表在连接之前已经取完
    const fetchedAt = { updatedAt: Date.now() - 1_000 }
    queryClient.setQueryData(sidebarKey, pages([session({})]), fetchedAt)
    queryClient.setQueryData(drawerKey, pages([session({})]), fetchedAt)
    queryClient.setQueryData(detailKey("session-1"), session({}), fetchedAt)
    const { client, fire } = fakeClient()
    build(client)

    fire("connect")

    expect(queryClient.getQueryState(sidebarKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(drawerKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState(detailKey("session-1"))?.isInvalidated).toBe(false)
    expect(listSessions).not.toHaveBeenCalled()
  })

  it("聊天页创建广播在 POST 响应前后都不会重复刷新，远端新会话只刷新分页列表", () => {
    queryClient.setQueryData(sidebarKey, pages([session({ id: "session-old", solution_id: "general_chat" })]))
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const { client, fire } = fakeClient()
    build(client)

    // 本地刚建的会话：广播带完整会话对象，直接插进列表首页，不回拉
    const local = session({ id: "session-local", solution_id: "general_chat" })
    fire("session:created", { session_id: local.id, session: local })
    expect(listIds(sidebarKey)).toEqual(["session-local", "session-old"])
    expect(invalidate).not.toHaveBeenCalled()
    // 广播先于 POST 响应到达时，随后的本地登记不再失效一次
    registerCreatedSession(local)
    expect(invalidate).not.toHaveBeenCalled()

    // 载荷不带会话对象（判断不了属于哪些列表）：只刷新分页列表
    fire("session:created", { session_id: "session-remote" })
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      ["sessions", "home-sidebar"],
      ["sessions", "mobile-drawer"],
      ["chat-groups", "sessions"],
    ])
  })

  it("其它客户端创建会话后刷新本地列表与 React Query 列表缓存", () => {
    queryClient.setQueryData(sidebarKey, pages([]))
    queryClient.setQueryData(drawerKey, pages([]))
    queryClient.setQueryData(groupKey, pages([]))
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const { client, fire } = fakeClient()
    build(client)

    const created = session({ id: "session-from-another-client", solution_id: "general_chat", intent: "别处新建" })
    fire("session:created", { session_id: created.id, session: created })
    const grouped = session({ id: "session-in-group", solution_id: "general_chat", chat_group_id: "group-1" })
    fire("session:created", { session_id: grouped.id, session: grouped })

    expect(queryClient.getQueryData<SessionInfo>(detailKey(created.id))?.intent).toBe("别处新建")
    expect(listIds(sidebarKey)).toEqual(["session-in-group", "session-from-another-client"])
    // 移动抽屉不显示分组内的会话
    expect(listIds(drawerKey)).toEqual(["session-from-another-client"])
    expect(listIds(groupKey)).toEqual(["session-in-group"])
    // 只有分组计数需要重取
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([["chat-groups"]])
  })

  it("首次连接和重连都补拉连接窗口内可能漏掉的新会话", () => {
    queryClient.setQueryData(sidebarKey, pages([session({})]), { updatedAt: Date.now() - 1_000 })
    const { client, fire } = fakeClient()
    build(client)

    fire("connect")
    expect(queryClient.getQueryState(sidebarKey)?.isInvalidated).toBe(true)

    // 列表已重新取过；断线期间又可能漏掉新会话
    queryClient.setQueryData(sidebarKey, pages([session({})]), { updatedAt: Date.now() - 1_000 })
    expect(queryClient.getQueryState(sidebarKey)?.isInvalidated).toBe(false)
    fire("disconnect")
    fire("connect")
    expect(queryClient.getQueryState(sidebarKey)?.isInvalidated).toBe(true)
  })

  it("一批创建事件到达时逐条插入列表首页，重复广播不重复插入，也不回拉", () => {
    queryClient.setQueryData(sidebarKey, pages([]))
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const { client, fire } = fakeClient()
    build(client)

    for (const id of ["session-1", "session-2", "session-3", "session-2"]) {
      fire("session:created", { session_id: id, session: session({ id, solution_id: "general_chat" }) })
    }

    expect(listIds(sidebarKey)).toEqual(["session-3", "session-2", "session-1"])
    expect(queryClient.getQueryData<Pages>(sidebarKey)?.pages[0].total).toBe(3)
    expect(invalidate).not.toHaveBeenCalled()
  })
})

describe("重连恢复", () => {
  it("重连恢复仍被页面订阅的项目房间，不恢复已退出项目", () => {
    const { client, socket, fire } = fakeClient()
    const router = build(client)
    router.subscribeAgentBoardProject(42)
    router.subscribeAgentBoardProject(42)
    router.subscribeAgentBoardProject(43)
    router.unsubscribeAgentBoardProject(43)
    socket.emit.mockClear()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")

    fire("connect")

    const subscribes = socket.emit.mock.calls.filter(([event]) => event === "agent-board:project:subscribe")
    expect(subscribes).toEqual([["agent-board:project:subscribe", { project_id: 42 }, expect.any(Function)]])
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["agent-board", "project", "42"] })
    const joined = subscribes[0]?.[2] as unknown as ((response: { ok: boolean }) => void) | undefined
    joined?.({ ok: true })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["agent-board", "projects"] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["agent-board", "project", "42"] })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["agent-board", "project", "43"] })
  })
})
