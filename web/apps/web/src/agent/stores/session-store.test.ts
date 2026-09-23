// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as sessionsApi from "../api/sessions"
import type { TurnProjection } from "../schemas/projection"
import type { SessionInfo } from "../schemas/session"
import type { Task } from "../schemas/task"
import { useTaskStore } from "./task-store"
import { useChatStore } from "./chat-store"
import { useUiStore } from "./ui-store"

vi.hoisted(() => {
  // session-store 间接拉到 ui-store 的系统主题监听，jsdom 默认没有
  // matchMedia；这段要在任何 import 解析之前跑。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub，不需要完整类型
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

import { reconcileSidebarSessionPage, useSessionStore } from "./session-store"

function session(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    id: "sess-1",
    intent: "",
    status: "created",
    created_at: "2026-08-18T00:00:00Z",
    updated_at: "2026-08-18T00:00:00Z",
    ...overrides,
  }
}

function turn(id: string, sequence = 1): TurnProjection {
  return {
    id,
    turn_id: id,
    sequence,
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [{ type: "text", content: id }],
    tool_calls: [],
  }
}

function userTurn(id: string, sequence = 1): TurnProjection {
  return { ...turn(id, sequence), role: "user" }
}

function projectedPageLike(turns: TurnProjection[]) {
  return { turns, nextBefore: null, currentMode: "executing" as const }
}

describe("fetchAllSessions", () => {
  it("刷新进行中新增的 viewer 会话不会被旧快照丢弃", async () => {
    let resolveList: (sessions: SessionInfo[]) => void = () => undefined
    const listSessions = vi.spyOn(sessionsApi, "listSessions").mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve
      }),
    )
    useSessionStore.setState({ sessions: [] })

    const refresh = useSessionStore.getState().fetchAllSessions()
    useSessionStore.setState({
      sessions: [
        session({
          id: "sess-viewer",
          viewer_role: "viewer",
          workspace_path: "/root/project",
        }),
      ],
    })
    resolveList([])
    await refresh

    expect(useSessionStore.getState().sessions).toEqual([
      expect.objectContaining({ id: "sess-viewer", viewer_role: "viewer", workspace_path: "/root/project" }),
    ])
    listSessions.mockRestore()
  })

  it("刷新进行中更新的 viewer 工作目录优先于旧详情快照", async () => {
    let resolveList: (sessions: SessionInfo[]) => void = () => undefined
    const listSessions = vi.spyOn(sessionsApi, "listSessions").mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve
      }),
    )
    vi.spyOn(sessionsApi, "getSession").mockResolvedValue(
      session({ id: "sess-viewer", workspace_path: null }),
    )
    useSessionStore.setState({
      sessions: [session({ id: "sess-viewer", viewer_role: "viewer", workspace_path: null })],
    })

    const refresh = useSessionStore.getState().fetchAllSessions()
    useSessionStore.setState({
      sessions: [session({ id: "sess-viewer", viewer_role: "viewer", workspace_path: "/root/project" })],
    })
    resolveList([])
    await refresh

    expect(useSessionStore.getState().sessions[0]).toEqual(
      expect.objectContaining({ id: "sess-viewer", workspace_path: "/root/project" }),
    )
    listSessions.mockRestore()
  })

  it("全局刷新时保留 viewer 会话的项目工作目录和只读标记", async () => {
    vi.spyOn(sessionsApi, "listSessions").mockResolvedValue([])
    vi.spyOn(sessionsApi, "getSession").mockResolvedValue(
      session({ id: "sess-viewer", status: "completed", workspace_path: null }),
    )
    useSessionStore.setState({
      sessions: [
        session({
          id: "sess-viewer",
          viewer_role: "viewer",
          workspace_path: "/root/project",
        }),
      ],
    })

    await useSessionStore.getState().fetchAllSessions()

    expect(useSessionStore.getState().sessions).toEqual([
      expect.objectContaining({
        id: "sess-viewer",
        viewer_role: "viewer",
        workspace_path: "/root/project",
      }),
    ])
    vi.restoreAllMocks()
  })

  it("请求期间切换会话时不把 activeSessionId 恢复成请求开始时的旧值", async () => {
    let resolveSessions: (sessions: SessionInfo[]) => void = () => undefined
    const pendingSessions = new Promise<SessionInfo[]>((resolve) => {
      resolveSessions = resolve
    })
    const listSessions = vi.spyOn(sessionsApi, "listSessions").mockReturnValue(pendingSessions)
    useSessionStore.setState({
      sessions: [session({ id: "sess-old" })],
      activeSessionId: "sess-old",
    })

    const refresh = useSessionStore.getState().fetchAllSessions()
    useSessionStore.setState({ activeSessionId: "sess-new" })
    resolveSessions([session({ id: "sess-old" }), session({ id: "sess-new" })])
    await refresh

    expect(useSessionStore.getState().activeSessionId).toBe("sess-new")
    listSessions.mockRestore()
  })

  it("并发刷新乱序完成时丢弃旧响应，不让旧列表覆盖新会话", async () => {
    let resolveOlder: (sessions: SessionInfo[]) => void = () => undefined
    let resolveNewer: (sessions: SessionInfo[]) => void = () => undefined
    const olderResponse = new Promise<SessionInfo[]>((resolve) => {
      resolveOlder = resolve
    })
    const newerResponse = new Promise<SessionInfo[]>((resolve) => {
      resolveNewer = resolve
    })
    const listSessions = vi
      .spyOn(sessionsApi, "listSessions")
      .mockReturnValueOnce(olderResponse)
      .mockReturnValueOnce(newerResponse)
    useSessionStore.setState({ sessions: [session({ id: "sess-old" })] })

    const olderRefresh = useSessionStore.getState().fetchAllSessions()
    const newerRefresh = useSessionStore.getState().fetchAllSessions()
    resolveNewer([session({ id: "sess-old" }), session({ id: "sess-new" })])
    await newerRefresh
    resolveOlder([session({ id: "sess-old" })])
    await olderRefresh

    expect(useSessionStore.getState().sessions.map(({ id }) => id)).toEqual([
      "sess-old",
      "sess-new",
    ])
    listSessions.mockRestore()
  })

  it("较新刷新失败时仍提交较旧的成功响应", async () => {
    let resolveOlder: (sessions: SessionInfo[]) => void = () => undefined
    let rejectNewer: (error: Error) => void = () => undefined
    const olderResponse = new Promise<SessionInfo[]>((resolve) => {
      resolveOlder = resolve
    })
    const newerResponse = new Promise<SessionInfo[]>((_resolve, reject) => {
      rejectNewer = reject
    })
    const listSessions = vi
      .spyOn(sessionsApi, "listSessions")
      .mockReturnValueOnce(olderResponse)
      .mockReturnValueOnce(newerResponse)
    useSessionStore.setState({ sessions: [session({ id: "sess-old" })] })

    const olderRefresh = useSessionStore.getState().fetchAllSessions()
    const newerRefresh = useSessionStore.getState().fetchAllSessions()
    rejectNewer(new Error("temporary failure"))
    await expect(newerRefresh).rejects.toThrow("temporary failure")
    resolveOlder([session({ id: "sess-old" }), session({ id: "sess-new" })])
    await olderRefresh

    expect(useSessionStore.getState().sessions.map(({ id }) => id)).toEqual([
      "sess-old",
      "sess-new",
    ])
    expect(useSessionStore.getState().loading).toBe(false)
    listSessions.mockRestore()
  })
})

describe("reloadSessionHistory", () => {
  it("把临时加载失败收口为 best-effort，不产生 rejected promise", async () => {
    const failure = new Error("temporary history failure")
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockRejectedValue(failure)
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockRejectedValue(failure)
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)

    await expect(
      useSessionStore.getState().reloadSessionHistory("reload-failure"),
    ).resolves.toBeUndefined()

    expect(getTurns).toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to reload session history",
      expect.any(Error),
    )
    getTurns.mockRestore()
    getSession.mockRestore()
    getTasks.mockRestore()
    consoleError.mockRestore()
  })

  it("撤权时清理会话且不让晚到的详情响应复活", async () => {
    let resolveDetail: (value: SessionInfo) => void = () => undefined
    const detail = vi.spyOn(sessionsApi, "getSession").mockReturnValue(
      new Promise<SessionInfo>((resolve) => {
        resolveDetail = resolve
      }),
    )
    const revoked = new BladeApiError(
      new Response(null, { status: 403, statusText: "Forbidden" }),
      "Access denied",
    )
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockRejectedValue(revoked)
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    useSessionStore.setState({
      sessions: [session({ id: "revoked-session", viewer_role: "viewer" })],
      activeSessionId: "revoked-session",
    })

    await expect(
      useSessionStore.getState().reloadSessionHistory("revoked-session"),
    ).resolves.toBeUndefined()
    expect(useSessionStore.getState().activeSessionId).toBeNull()
    expect(useSessionStore.getState().sessions).toEqual([])

    resolveDetail(session({ id: "revoked-session", viewer_role: "viewer" }))
    await Promise.resolve()
    await Promise.resolve()
    expect(useSessionStore.getState().sessions).toEqual([])

    getTurns.mockRestore()
    getTasks.mockRestore()
    detail.mockRestore()
  })
})

describe("refreshSessionHistory pagination handoff", () => {
  it("首屏请求在途时保留新发消息，随后只由 live user 确认", async () => {
    const sessionId = "history-with-optimistic"
    let resolveHistory: (history: {
      page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>
      tasks: null
    }) => void = () => undefined
    const history = new Promise<{
      page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>
      tasks: null
    }>((resolve) => {
      resolveHistory = resolve
    })
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockResolvedValue(session({ id: sessionId }))
    useSessionStore.setState({ sessions: [session({ id: sessionId })] })
    useChatStore.getState().setTurns(sessionId, [])

    const refresh = useSessionStore.getState().refreshSessionHistory(sessionId, () => history)
    useChatStore.getState().addUserMessage(sessionId, "new", "request-new")
    resolveHistory({
      page: {
        turns: [userTurn("old-user")],
        nextBefore: null,
        currentMode: "executing",
      },
      tasks: null,
    })
    await refresh

    expect(useChatStore.getState().turns[sessionId]?.map(({ turn_id }) => turn_id)).toEqual([
      "old-user",
      "local-user-request-new",
    ])
    useChatStore.getState().upsertTurn(sessionId, {
      ...userTurn("confirmed-user", 2),
      client_request_id: "request-new",
    })
    expect(useChatStore.getState().turns[sessionId]).toEqual([
      expect.objectContaining({ turn_id: "old-user" }),
      expect.objectContaining({
        turn_id: "confirmed-user",
        client_render_id: "local-user-request-new",
      }),
    ])
    getSession.mockRestore()
  })

  it("live AskUser answer marker 原子替换乐观消息", () => {
    const sessionId = "ask-answer-marker"
    useChatStore.getState().setTurns(sessionId, [])
    useChatStore.getState().addUserMessage(sessionId, "选择 A", "answer-request")

    useChatStore.getState().upsertTurn(sessionId, {
      ...turn("answer-entry"),
      role: "assistant",
      blocks: [
        {
          type: "ask_user_answer",
          content: {
            tool_call_id: "ask-1",
            selections: { 0: [0] },
            custom: {},
            answer: "选择 A",
          },
          tool_call_id: "ask-1",
        },
      ],
      client_request_id: "answer-request",
    })

    expect(useChatStore.getState().turns[sessionId]).toEqual([
      expect.objectContaining({
        turn_id: "answer-entry",
        client_render_id: "local-user-answer-request",
      }),
    ])
    expect(useChatStore.getState().messages[sessionId]).toEqual([
      expect.objectContaining({
        role: "user",
        content: "选择 A",
        render_id: "local-user-answer-request",
      }),
    ])
  })

  it("首次由 patch 到达的 AskUser answer marker 也替换乐观消息", () => {
    const sessionId = "ask-answer-marker-patch"
    useChatStore.getState().setTurns(sessionId, [])
    useChatStore.getState().addUserMessage(sessionId, "选择 A", "answer-request")
    const marker = {
      ...turn("answer-entry"),
      role: "assistant" as const,
      blocks: [
        {
          type: "ask_user_answer" as const,
          content: { answer: "选择 A" },
          tool_call_id: "ask-1",
        },
      ],
      client_request_id: "answer-request",
    }

    useChatStore.getState().applyTurnPatch(sessionId, {
      sequence: 2,
      turn_id: marker.turn_id,
      loop_id: "root",
      patch_type: "upsert",
      data: { turn: marker },
    })

    expect(useChatStore.getState().turns[sessionId]).toEqual([
      expect.objectContaining({
        turn_id: "answer-entry",
        client_render_id: "local-user-answer-request",
      }),
    ])
  })

  it("repair 失败时恢复当前窗口的分页游标", async () => {
    const sessionId = "repair-failure"
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockResolvedValue(session({ id: sessionId }))
    useSessionStore.setState({
      sessions: [session({ id: sessionId })],
      historyNextBefore: { [sessionId]: "cursor-current" },
      historyLoadingOlder: { [sessionId]: true },
    })

    await expect(
      useSessionStore.getState().refreshSessionHistory(sessionId, async () => {
        throw new Error("temporary failure")
      }),
    ).rejects.toThrow("temporary failure")

    expect(useSessionStore.getState().historyNextBefore[sessionId]).toBe("cursor-current")
    expect(useSessionStore.getState().historyLoadingOlder[sessionId]).toBe(false)
    getSession.mockRestore()
  })

  it("排队 repair 失败时恢复前一项刚提交的游标", async () => {
    const sessionId = "queued-repair-failure"
    let resolveFirst: (history: {
      page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>
      tasks: null
    }) => void = () => undefined
    const firstPage = new Promise<{
      page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>
      tasks: null
    }>((resolve) => {
      resolveFirst = resolve
    })
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockResolvedValue(session({ id: sessionId }))
    useSessionStore.setState({
      sessions: [session({ id: sessionId })],
      historyNextBefore: { [sessionId]: "cursor-old" },
      historyLoadingOlder: {},
    })

    const first = useSessionStore.getState().refreshSessionHistory(sessionId, () => firstPage)
    const second = useSessionStore.getState().refreshSessionHistory(sessionId, async () => {
      throw new Error("queued failure")
    })
    resolveFirst({
      page: {
        turns: [turn("repaired")],
        nextBefore: "cursor-new",
        currentMode: "executing",
      },
      tasks: null,
    })

    await expect(first).resolves.toBeUndefined()
    await expect(second).rejects.toThrow("queued failure")
    expect(useSessionStore.getState().historyNextBefore[sessionId]).toBe("cursor-new")
    getSession.mockRestore()
  })

  it("repair 释放旧分页去重槽并阻止旧响应覆盖新窗口", async () => {
    const sessionId = "repair-pagination"
    let resolveOld: (page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>) => void =
      () => undefined
    let resolveNew: (page: Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>) => void =
      () => undefined
    const oldPage = new Promise<Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>>(
      (resolve) => {
        resolveOld = resolve
      },
    )
    const newPage = new Promise<Awaited<ReturnType<typeof sessionsApi.getSessionTurnsPage>>>(
      (resolve) => {
        resolveNew = resolve
      },
    )
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockReturnValueOnce(oldPage)
      .mockReturnValueOnce(newPage)
    const getSession = vi
      .spyOn(sessionsApi, "getSession")
      .mockResolvedValue(session({ id: sessionId }))
    useSessionStore.setState({
      sessions: [session({ id: sessionId })],
      historyNextBefore: { [sessionId]: "cursor-a" },
      historyLoadingOlder: {},
      historyWindowRevision: {},
    })
    useChatStore.getState().setTurns(sessionId, [turn("current")])

    const staleRequest = useSessionStore.getState().loadOlderHistory(sessionId)
    await useSessionStore.getState().refreshSessionHistory(sessionId, async () => ({
      page: {
        turns: [turn("repaired", 2)],
        nextBefore: "cursor-b",
        currentMode: "executing",
      },
      tasks: null,
    }))

    expect(useSessionStore.getState().historyWindowRevision[sessionId]).toBe(1)
    const repairedRequest = useSessionStore.getState().loadOlderHistory(sessionId)
    expect(getTurns).toHaveBeenNthCalledWith(2, sessionId, { before: "cursor-b" })

    resolveOld({
      turns: [turn("stale", 0)],
      nextBefore: null,
      currentMode: "executing",
    })
    await expect(staleRequest).resolves.toBe(false)
    expect(useSessionStore.getState().historyLoadingOlder[sessionId]).toBe(true)

    resolveNew({
      turns: [turn("older", 1)],
      nextBefore: null,
      currentMode: "executing",
    })
    await expect(repairedRequest).resolves.toBe(true)
    expect(useSessionStore.getState().historyLoadingOlder[sessionId]).toBe(false)
    expect(useChatStore.getState().turns[sessionId]?.map(({ turn_id }) => turn_id)).toEqual([
      "older",
      "repaired",
    ])

    getTurns.mockRestore()
    getSession.mockRestore()
  })
})

describe("deleteSession", () => {
  it("删除刷新被更新世代取代时也不会重新选中刚删除的会话", async () => {
    let resolveDeleteRefresh: (sessions: SessionInfo[]) => void = () => undefined
    let resolveWinningRefresh: (sessions: SessionInfo[]) => void = () => undefined
    const deleteRefresh = new Promise<SessionInfo[]>((resolve) => {
      resolveDeleteRefresh = resolve
    })
    const winningRefresh = new Promise<SessionInfo[]>((resolve) => {
      resolveWinningRefresh = resolve
    })
    const deleteRequest = vi
      .spyOn(sessionsApi, "deleteSession")
      .mockResolvedValue({ deleted: true })
    const listSessions = vi
      .spyOn(sessionsApi, "listSessions")
      .mockReturnValueOnce(deleteRefresh)
      .mockReturnValueOnce(winningRefresh)
    useSessionStore.setState({
      sessions: [session({ id: "sess-deleted" })],
      activeSessionId: "sess-deleted",
    })

    const deletion = useSessionStore.getState().deleteSession("sess-deleted")
    await vi.waitFor(() => expect(listSessions).toHaveBeenCalledOnce())
    const newerRefresh = useSessionStore.getState().fetchAllSessions()
    resolveDeleteRefresh([session({ id: "sess-deleted" })])
    await deletion

    expect(useSessionStore.getState().activeSessionId).toBeNull()
    resolveWinningRefresh([])
    await newerRefresh
    deleteRequest.mockRestore()
    listSessions.mockRestore()
  })
})

describe("updateSessionStatus", () => {
  let queryClient: QueryClient
  const listKey = ["sessions", "home-sidebar", "user-1"]
  const groupKey = ["chat-groups", "sessions", "group-1", "sidebar"]

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [session({}), session({ id: "other" })] })
    const page = (items: SessionInfo[], offset: number) => ({ items, total: 2, limit: 1, offset })
    const data = {
      pages: [page([session({ id: "other" })], 0), page([session({})], 1)],
      pageParams: [0, 1],
    }
    queryClient.setQueryData(listKey, data)
    queryClient.setQueryData(groupKey, data)
  })

  it("运行状态更新已加载的分页行且不改变服务端分页顺序", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "running")

    expect(invalidateSpy).not.toHaveBeenCalled()
    const data = queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }>; pageParams: number[] }>(listKey)!
    expect(data.pages.flatMap((page) => page.items).map((item) => item.id)).toEqual(["other", "sess-1"])
    expect(data.pages[1].items[0].status).toBe("running")
    expect(data.pageParams).toEqual([0, 1])
    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(groupKey)?.pages[1].items[0].status).toBe("running")
    expect(useSessionStore.getState().sessions[0].status).toBe("running")
  })

  it("等待输入和结束态也更新缓存，不发列表请求", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "waiting_for_input")
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(listKey)?.pages[1].items[0].status).toBe("completed")
  })

  it("终态用单条会话详情同步服务端时间，不重拉分页", async () => {
    const serverTime = "2026-08-19T01:00:00Z"
    const detail = vi.spyOn(sessionsApi, "getSession").mockResolvedValue(session({ status: "completed", updated_at: serverTime }))
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "completed")

    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe(serverTime))
    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(listKey)?.pages[1].items[0].updated_at).toBe(serverTime)
    expect(invalidateSpy).not.toHaveBeenCalled()
    detail.mockRestore()
  })

  it("终态和紧随其后的历史对账复用同一次详情请求", async () => {
    let resolveDetail!: (detail: SessionInfo) => void
    const detail = vi.spyOn(sessionsApi, "getSession").mockReturnValue(new Promise((resolve) => { resolveDetail = resolve }))
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")
    const history = useSessionStore.getState().refreshSessionHistory("sess-1", async () => ({
      page: { turns: [], nextBefore: null, currentMode: "executing" }, tasks: null,
    }))

    await Promise.resolve()
    expect(detail).toHaveBeenCalledOnce()
    resolveDetail(session({ status: "completed", updated_at: "2026-08-19T01:00:00Z" }))
    await history
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe("2026-08-19T01:00:00Z"))
    detail.mockRestore()
  })

  it("首次分页请求晚于状态事件返回时保留新状态，不受浏览器与服务端时钟差影响", async () => {
    queryClient.removeQueries({ queryKey: listKey })
    const oldPage = { items: [session({ status: "created", updated_at: "2099-01-01T00:00:00Z" })], total: 1, limit: 1, offset: 0 }
    let resolveOld!: (value: typeof oldPage) => void
    const olderQuery = queryClient.fetchQuery({
      queryKey: listKey,
      queryFn: async () => ({
        pages: [await reconcileSidebarSessionPage(new Promise<typeof oldPage>((resolve) => { resolveOld = resolve }))],
        pageParams: [0],
      }),
    })

    useSessionStore.getState().updateSessionStatus("sess-1", "running")
    resolveOld(oldPage)
    await olderQuery

    const data = queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(listKey)!
    expect(data.pages[0].items[0].status).toBe("running")
    expect((await reconcileSidebarSessionPage(Promise.resolve(oldPage))).items[0].status).toBe("created")
  })

  it("模型、回放、技能绑定和记忆变更校准服务端更新时间", async () => {
    const detail = vi.spyOn(sessionsApi, "getSession")
      .mockResolvedValueOnce(session({ updated_at: "2026-08-19T01:00:00Z" }))
      .mockResolvedValueOnce(session({ updated_at: "2026-08-19T01:01:00Z" }))
      .mockResolvedValueOnce(session({ updated_at: "2026-08-19T01:02:00Z" }))
      .mockResolvedValueOnce(session({ updated_at: "2026-08-19T01:03:00Z" }))

    for (const [patch, updatedAt] of [
      [{ model: "new-model" }, "2026-08-19T01:00:00Z"],
      [{ replay_state: { status: "replay" } }, "2026-08-19T01:01:00Z"],
      [{ bound_skill_id: "skill-1" }, "2026-08-19T01:02:00Z"],
      [{ memory_enabled: false }, "2026-08-19T01:03:00Z"],
    ] as const) {
      useSessionStore.getState().patchSession("sess-1", patch)
      await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe(updatedAt))
    }

    expect(detail).toHaveBeenCalledTimes(4)
    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(listKey)?.pages[1].items[0].updated_at).toBe("2026-08-19T01:03:00Z")
    detail.mockRestore()
  })

  it("终态之后生成标题和变更工作目录仍校准服务端时间", async () => {
    const detail = vi.spyOn(sessionsApi, "getSession")
      .mockResolvedValueOnce(session({ status: "completed", updated_at: "2026-08-19T01:00:00Z" }))
      .mockResolvedValueOnce(session({ status: "completed", intent: "新标题", updated_at: "2026-08-19T01:01:00Z" }))
      .mockResolvedValueOnce(session({ status: "completed", workspace_path: "/work", updated_at: "2026-08-19T01:02:00Z" }))
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "completed")
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe("2026-08-19T01:00:00Z"))
    useSessionStore.getState().patchSession("sess-1", { intent: "新标题" })
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe("2026-08-19T01:01:00Z"))
    useSessionStore.getState().patchSession("sess-1", { workspace_path: "/work" })
    await vi.waitFor(() => expect(useSessionStore.getState().sessions[0].updated_at).toBe("2026-08-19T01:02:00Z"))

    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(listKey)?.pages[1].items[0].updated_at).toBe("2026-08-19T01:02:00Z")
    expect(invalidateSpy).not.toHaveBeenCalled()
    detail.mockRestore()
  })

  it("上一轮终态详情晚到时不覆盖下一轮运行", async () => {
    let resolveDetail!: (detail: ReturnType<typeof session>) => void
    const detail = vi.spyOn(sessionsApi, "getSession").mockReturnValue(new Promise((resolve) => { resolveDetail = resolve }))
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")
    await vi.waitFor(() => expect(detail).toHaveBeenCalledOnce())
    useSessionStore.getState().updateSessionStatus("sess-1", "running")

    resolveDetail(session({ status: "completed", updated_at: "2020-01-01T00:00:00Z" }))
    await Promise.resolve()
    expect(useSessionStore.getState().sessions[0].status).toBe("running")
    expect(useSessionStore.getState().sessions[0].updated_at).not.toBe("2020-01-01T00:00:00Z")
    detail.mockRestore()
  })

  it("通过通用 patch 更新分组侧栏缓存", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().patchSession("sess-1", { status: "completed" })

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<{ pages: Array<{ items: SessionInfo[] }> }>(groupKey)?.pages[1].items[0].status).toBe("completed")
    expect(useSessionStore.getState().sessions[0].status).toBe("completed")
  })

  it("会话移动分组时重新获取列表成员", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    useSessionStore.getState().patchSession("sess-1", { chat_group_id: "group-2" })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "mobile-drawer"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["chat-groups", "sessions"] })
  })
})

describe("setActiveSession", () => {
  it("把详情中的记忆状态合回已有的最小会话，同时保留项目工作目录", async () => {
    vi.spyOn(sessionsApi, "getSession").mockResolvedValue(
      session({
        id: "sess-factory",
        memory_enabled: false,
        workspace_path: "/standalone/session",
      }),
    )
    vi.spyOn(sessionsApi, "getSessionTurns").mockResolvedValue([])
    vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    useSessionStore.setState({
      sessions: [
        session({
          id: "sess-factory",
          memory_enabled: undefined,
          workspace_path: "/project/workspace",
        }),
      ],
    })

    useSessionStore.getState().setActiveSession("sess-factory")

    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions[0]).toEqual(
        expect.objectContaining({
          memory_enabled: false,
          workspace_path: "/project/workspace",
        }),
      )
    })
    vi.restoreAllMocks()
  })

  it("较早发出的详情晚到时不覆盖期间保存的记忆和标题", async () => {
    let resolveDetail: (value: SessionInfo) => void = () => undefined
    vi.spyOn(sessionsApi, "getSession").mockReturnValue(
      new Promise((resolve) => {
        resolveDetail = resolve
      }),
    )
    vi.spyOn(sessionsApi, "getSessionTurns").mockResolvedValue([])
    vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    useSessionStore.setState({
      sessions: [session({ id: "sess-race", intent: "旧标题", memory_enabled: true })],
    })

    useSessionStore.getState().setActiveSession("sess-race")
    useSessionStore.getState().patchSession("sess-race", {
      intent: "新标题",
      memory_enabled: false,
    })
    resolveDetail(session({ id: "sess-race", intent: "旧标题", memory_enabled: true }))

    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions[0]).toEqual(
        expect.objectContaining({ intent: "新标题", memory_enabled: false }),
      )
    })
    vi.restoreAllMocks()
  })

  it("同一世代的重复激活复用一次详情请求", async () => {
    let resolveDetail: (value: SessionInfo) => void = () => undefined
    const getSession = vi.spyOn(sessionsApi, "getSession").mockReturnValue(
      new Promise<SessionInfo>((resolve) => {
        resolveDetail = resolve
      }),
    )
    vi.spyOn(sessionsApi, "getSessionTurns").mockResolvedValue([])
    vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    useSessionStore.setState({ sessions: [session({ id: "sess-dedupe" })] })

    // 进入一个会话时页面级 effect 和会话级 effect 会各调一次，两次都想要
    // 同一份详情，不该各发一次请求。
    useSessionStore.getState().setActiveSession("sess-dedupe")
    useSessionStore.getState().setActiveSession("sess-dedupe")
    useSessionStore.getState().setActiveSession("sess-dedupe")

    // 详情请求在微任务里发起，先让第一个请求出队再断言后续调用没有额外请求。
    await Promise.resolve()
    expect(getSession).toHaveBeenCalledTimes(1)

    resolveDetail(session({ id: "sess-dedupe" }))
    await vi.waitFor(() => {
      expect(useSessionStore.getState().activeSessionId).toBe("sess-dedupe")
      // 请求结束后 in-flight 条目会被清掉，再去重就不成立了：
      // 下一次激活代表新的刷新意图。
      expect(getSession).toHaveBeenCalledTimes(1)
    })

    useSessionStore.getState().setActiveSession("sess-dedupe")
    // 让 .finally 里的 in-flight 清理先跑完，再见下一个激活。
    await new Promise((resolve) => setTimeout(resolve, 0))
    useSessionStore.getState().setActiveSession("sess-dedupe")
    await Promise.resolve()
    expect(getSession).toHaveBeenCalledTimes(2)
    vi.restoreAllMocks()
  })
})

describe("registerCreatedSession", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [] })
  })

  it("在共享的注册路径里统一失效侧栏缓存，任何创建会话的入口都不需要各自记得调用——见 PR #1769 review 意见：Software Factory / Solution builder 等入口曾经漏掉手动加的调用", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().registerCreatedSession(session({ id: "sess-new" }))

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("fresh=false（恢复已存在的会话）不触发失效——服务端列表里本来就有，不用多打一次请求", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore
      .getState()
      .registerCreatedSession(session({ id: "sess-existing" }), "executing", { fresh: false })

    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

describe("upsertSession", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [] })
  })

  it("本地第一次见到这个 session 时失效——SolutionShell 等布局只调用 upsertSession（不走 registerCreatedSession），漏了这条路径会让新会话同样不实时出现在侧栏（见 PR #1772 review 意见）", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().upsertSession(session({ id: "sess-new" }))

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("已经在本地 sessions 里的会话再次 upsert（刷新 detail）不重复失效——避免用户反复打开同一个已有会话时频繁多打请求", () => {
    useSessionStore.setState({ sessions: [session({ id: "sess-existing" })] })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().upsertSession(session({ id: "sess-existing", intent: "更新后的标题" }))

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].intent).toBe("更新后的标题")
  })
})

describe("locateHistoryWindow", () => {
  it("成功后整窗换成目标到最新，并把顶部游标交给目标自己", async () => {
    const window = [userTurn("t1", 1), turn("t2", 2), userTurn("t3", 3)]
    useChatStore.getState().setTurns("locate-ok", window)
    useSessionStore.setState({ historyNextBefore: { "locate-ok": "t1" } })
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockResolvedValue({
        turns: [userTurn("t3", 3), turn("t4", 4)],
        nextBefore: "t3",
        currentMode: "executing",
      })

    await expect(
      useSessionStore.getState().locateHistoryWindow("locate-ok", "t3"),
    ).resolves.toBe(true)

    // 定位要能被中止（改选下一条时），所以请求带上了 AbortSignal。
    expect(getTurns).toHaveBeenCalledWith(
      "locate-ok",
      { fromEntryId: "t3" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(useChatStore.getState().turns["locate-ok"]?.map((item) => item.turn_id)).toEqual([
      "t3",
      "t4",
    ])
    // 窗口首条就是目标：继续向上滚动接着它的 before 游标翻更早的页。
    expect(useSessionStore.getState().historyNextBefore["locate-ok"]).toBe("t3")
    getTurns.mockRestore()
  })

  it("失败时保留原窗口与原游标，返回 false 交给调用方重试", async () => {
    const window = [userTurn("t1", 1), turn("t2", 2)]
    useChatStore.getState().setTurns("locate-fail", window)
    useSessionStore.setState({ historyNextBefore: { "locate-fail": "t1" } })
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockRejectedValue(new Error("boom"))

    await expect(
      useSessionStore.getState().locateHistoryWindow("locate-fail", "t-missing"),
    ).resolves.toBe(false)

    expect(useChatStore.getState().turns["locate-fail"]?.map((item) => item.turn_id)).toEqual([
      "t1",
      "t2",
    ])
    expect(useSessionStore.getState().historyNextBefore["locate-fail"]).toBe("t1")
    getTurns.mockRestore()
  })

  it("被下一次点击取代的定位晚回来时不换窗口（返回 false）", async () => {
    useChatStore.getState().setTurns("locate-race", [userTurn("u1", 1), turn("a1", 2)])
    useSessionStore.setState({ historyNextBefore: { "locate-race": "u1" } })
    let resolveOld!: (page: {
      turns: TurnProjection[]
      nextBefore: string | null
      currentMode: "executing"
    }) => void
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve
        }),
      )
      .mockResolvedValueOnce({
        turns: [userTurn("u9", 9), turn("a9", 10)],
        nextBefore: "u9",
        currentMode: "executing",
      })

    // 用户在第一次定位还在途时改点了另一条：两次定位共用同一条替换队列，
    // 后一次排在前一次后面。
    const stale = useSessionStore.getState().locateHistoryWindow("locate-race", "u1")
    const fresh = useSessionStore.getState().locateHistoryWindow("locate-race", "u9")

    // 先发的那次现在才回来：它换的不是用户最后点的目标，整条丢弃。
    resolveOld({
      turns: [userTurn("u-old", 1)],
      nextBefore: "u-old",
      currentMode: "executing",
    })
    await expect(stale).resolves.toBe(false)
    expect(
      useChatStore.getState().turns["locate-race"]?.map((item) => item.turn_id),
    ).not.toContain("u-old")

    await expect(fresh).resolves.toBe(true)
    expect(useChatStore.getState().turns["locate-race"]?.map((item) => item.turn_id)).toEqual([
      "u9",
      "a9",
    ])
    getTurns.mockRestore()
  })
})

describe("权威刷新取窗口", () => {
  it("乐观用户消息不能作为服务端历史锚点", async () => {
    useChatStore.getState().setTurns("optimistic-anchor", [userTurn("local-user-pwd")])
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    const getTurns = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue(projectedPageLike([]))

    await useSessionStore.getState().refreshSessionHistory("optimistic-anchor")
    expect(getTurns).toHaveBeenCalledWith("optimistic-anchor", undefined)
    getTurns.mockRestore()
    getTasks.mockRestore()
  })

  it("按当前窗口第一条发言取窗口，不换成最新一页", async () => {
    useChatStore
      .getState()
      .setTurns("window-anchor", [userTurn("u-old", 1), turn("a1", 2), turn("a2", 3)])
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    const getTurns = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [userTurn("u-old", 1), turn("a1", 2), turn("a2", 3)],
      nextBefore: "u-old",
      currentMode: "executing",
    })

    // 用户往上翻过 / 定位过（窗口首条是 u-old）：运行结束的对账要按窗口首条取窗口。
    await useSessionStore.getState().refreshSessionHistory("window-anchor")
    expect(getTurns).toHaveBeenCalledWith("window-anchor", { fromEntryId: "u-old" })
    getTurns.mockRestore()
    getTasks.mockRestore()
  })

  it("排队的对账在真正开始时才取锚点", async () => {
    useChatStore.getState().setTurns("window-late", [userTurn("older", 1), turn("a1", 2)])
    let resolveLocate!: (page: {
      turns: TurnProjection[]
      nextBefore: string | null
      currentMode: "executing"
    }) => void
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveLocate = resolve
        }),
      )
      .mockResolvedValueOnce(projectedPageLike([turn("a2", 3)]))

    // 定位挂起 → 对账入队（此时窗口首条还是 older）→ 定位落地（窗口换成 target）。
    const pending = useSessionStore.getState().locateHistoryWindow("window-late", "target")
    const refresh = useSessionStore.getState().refreshSessionHistory("window-late")
    resolveLocate(projectedPageLike([userTurn("target", 5), turn("a2", 6)]))
    await pending
    await refresh

    // 轮到对账时窗口首条已经是 target：要按它取窗口，不能拿入队时那条旧的 older。
    await vi.waitFor(() => expect(getTurns).toHaveBeenCalledTimes(2))
    expect(getTurns).toHaveBeenNthCalledWith(2, "window-late", { fromEntryId: "target" })
    getTurns.mockRestore()
    getTasks.mockRestore()
  })

  it("窗口首条已经不在分支上（404）时回落最新一页", async () => {
    useChatStore.getState().setTurns("window-gone", [userTurn("u-old", 1), turn("a1", 2)])
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockRejectedValueOnce(Object.assign(new Error("entry not found"), { status: 404 }))
      .mockResolvedValueOnce(projectedPageLike([turn("a2", 3)]))

    await useSessionStore.getState().refreshSessionHistory("window-gone")
    expect(getTurns).toHaveBeenNthCalledWith(2, "window-gone", undefined)
    expect(useChatStore.getState().turns["window-gone"]?.map((item) => item.turn_id)).toEqual(["a2"])
    getTurns.mockRestore()
    getTasks.mockRestore()
  })
})

describe("任务列表不挡历史", () => {
  it("先发的任务请求晚回来时，不覆盖后发的快照", async () => {
    useChatStore.getState().setTurns("tasks-order", [userTurn("u1", 1)])
    let resolveFirst!: (tasks: Task[]) => void
    const first = new Promise<Task[]>((resolve) => {
      resolveFirst = resolve
    })
    const getTasks = vi
      .spyOn(sessionsApi, "getSessionTasks")
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([{ id: "new", status: "pending" } as Task])
    const getTurns = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [userTurn("u1", 1), turn("a1", 2)],
      nextBefore: "u1",
      currentMode: "executing",
    })

    await useSessionStore.getState().refreshSessionHistory("tasks-order")
    await useSessionStore.getState().refreshSessionHistory("tasks-order")
    // 第二次已经写进 new 了，第一次这才回来：不能把任务 store 改回旧快照
    resolveFirst([{ id: "old", status: "pending" } as Task])
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(useTaskStore.getState().tasks["tasks-order"]?.map((item) => item.id)).toEqual(["new"])
    getTurns.mockRestore()
    getTasks.mockRestore()
  })

  it("重载之后，旧的任务响应仍然写不进去", async () => {
    useChatStore.getState().setTurns("tasks-reload", [userTurn("u1", 1)])
    let resolveFirst!: (tasks: Task[]) => void
    const first = new Promise<Task[]>((resolve) => {
      resolveFirst = resolve
    })
    const getTasks = vi
      .spyOn(sessionsApi, "getSessionTasks")
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce([{ id: "new", status: "pending" } as Task])
    const getTurns = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [userTurn("u1", 1), turn("a1", 2)],
      nextBefore: "u1",
      currentMode: "executing",
    })

    await useSessionStore.getState().refreshSessionHistory("tasks-reload")
    // 重载：序号必须往前走，不能让下一次请求又拿到 1（在途那次就是 1）
    await useSessionStore.getState().reloadSessionHistory("tasks-reload")
    resolveFirst([{ id: "old", status: "pending" } as Task])
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(useTaskStore.getState().tasks["tasks-reload"]?.map((item) => item.id)).toEqual(["new"])
    getTurns.mockRestore()
    getTasks.mockRestore()
  })

  it("任务接口挂着时，历史窗口照样提交", async () => {
    useChatStore.getState().setTurns("tasks-hang", [userTurn("u1", 1)])
    const getTasks = vi
      .spyOn(sessionsApi, "getSessionTasks")
      .mockReturnValue(new Promise(() => {}) as never)
    const getTurns = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [userTurn("u1", 1), turn("a1", 2)],
      nextBefore: "u1",
      currentMode: "executing",
    })

    // 任务接口一直不返回也不该挡住窗口：它只是附带的，并进等待会让排队在后面的定位一起卡住。
    await useSessionStore.getState().refreshSessionHistory("tasks-hang")

    expect(useChatStore.getState().turns["tasks-hang"]?.map((item) => item.turn_id)).toEqual([
      "u1",
      "a1",
    ])
    getTurns.mockRestore()
    getTasks.mockRestore()
  })
})

describe("cancelPendingLocate", () => {
  it("取消后晚到的定位既不换窗口，也不丢掉原有游标", async () => {
    useChatStore.getState().setTurns("locate-cancel", [userTurn("u1", 1), turn("a1", 2)])
    useSessionStore.setState({ historyNextBefore: { "locate-cancel": "u1" } })
    let resolvePending!: (page: {
      turns: TurnProjection[]
      nextBefore: string | null
      currentMode: "executing"
    }) => void
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockReturnValue(
        new Promise((resolve) => {
          resolvePending = resolve
        }),
      )

    const pending = useSessionStore.getState().locateHistoryWindow("locate-cancel", "u1")
    const signal = (getTurns.mock.calls[0]?.[2] as RequestInit | undefined)?.signal
    expect(signal?.aborted).toBe(false)
    useSessionStore.getState().cancelPendingLocate("locate-cancel")
    // 中止在途请求：不只是不落地，也别再占着替换队列（排队中的新一次不该等它）。
    expect(signal?.aborted).toBe(true)
    resolvePending({
      turns: [userTurn("u-old", 1)],
      nextBefore: "u-old",
      currentMode: "executing",
    })

    await expect(pending).resolves.toBe(false)
    expect(useChatStore.getState().turns["locate-cancel"]?.map((item) => item.turn_id)).toEqual([
      "u1",
      "a1",
    ])
    // 换窗口时先把游标清成 null 了：被取消之后要还回去，否则当前窗口还在、
    // 向上翻页却没了锚点。
    expect(useSessionStore.getState().historyNextBefore["locate-cancel"]).toBe("u1")
    getTurns.mockRestore()
  })
})

describe("切换会话", () => {
  it("保留路由先行指定给目标会话的浏览器选择", async () => {
    useSessionStore.setState({ activeSessionId: "switch-old" })
    useUiStore.setState({ browserSelectedSessionId: "switch-new" })
    vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])
    vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [],
      nextBefore: null,
      currentMode: "executing",
    } as never)
    vi.spyOn(sessionsApi, "getSession").mockResolvedValue(session({ id: "switch-new" }))

    useSessionStore.getState().setActiveSession("switch-new")
    expect(useUiStore.getState().browserSelectedSessionId).toBe("switch-new")
    await vi.waitFor(() => {
      expect(useSessionStore.getState().sessions.some((item) => item.id === "switch-new")).toBe(true)
    })
    vi.restoreAllMocks()
  })

  it("切走时会中止上一个会话在途的定位，切回来不必排在它后面", async () => {
    useChatStore.getState().setTurns("switch-a", [userTurn("u1", 1), turn("a1", 2)])
    useChatStore.getState().setTurns("switch-b", [userTurn("u2", 3), turn("a2", 4)])
    useSessionStore.setState({
      activeSessionId: "switch-a",
      historyNextBefore: { "switch-a": "u1" },
    })
    let resolvePending!: (page: {
      turns: TurnProjection[]
      nextBefore: string | null
      currentMode: "executing"
    }) => void
    const getTurns = vi
      .spyOn(sessionsApi, "getSessionTurnsPage")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePending = resolve
        }),
      )
    const getTasks = vi.spyOn(sessionsApi, "getSessionTasks").mockResolvedValue([])

    const pending = useSessionStore.getState().locateHistoryWindow("switch-a", "u1")
    const signal = (getTurns.mock.calls[0]?.[2] as RequestInit | undefined)?.signal
    expect(signal?.aborted).toBe(false)
    useUiStore.setState({ browserSelectedSessionId: "switch-a" })
    useSessionStore.getState().setActiveSession("switch-b")
    expect(useUiStore.getState().browserSelectedSessionId).toBeNull()
    // 不中的话，这条定位还占着 switch-a 的替换队列：切回去时初始历史排在它后面，
    // 用户看到的就是"一直加载不出来"。
    expect(signal?.aborted).toBe(true)
    resolvePending({
      turns: [userTurn("u1", 1), turn("a1", 2)],
      nextBefore: "u1",
      currentMode: "executing",
    })
    await expect(pending).resolves.toBe(false)

    getTurns.mockRestore()
    getTasks.mockRestore()
  })
})
