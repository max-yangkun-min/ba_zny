// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as sessionsApi from "../api/sessions"
import type { TurnProjection } from "../schemas/projection"
import type { SessionInfo } from "../schemas/session"
import { useChatStore } from "./chat-store"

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

import { useSessionStore } from "./session-store"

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

    expect(getTurns).toHaveBeenCalledWith("reload-failure")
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

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [session({})] })
  })

  it("状态变化时让侧栏的 React Query 缓存失效——否则 running/waiting_for_input/completed 图标要等到别的操作顺带刷新侧栏才会出现", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "running")

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "mobile-drawer"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["chat-groups", "sessions"] })
    expect(useSessionStore.getState().sessions[0].status).toBe("running")
  })

  it("每次状态变化都失效，等待输入/结束态也不例外", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "waiting_for_input")
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")

    expect(invalidateSpy).toHaveBeenCalledTimes(6)
  })

  it("通过通用 patch 写入状态时也失效分组侧栏缓存", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().patchSession("sess-1", { status: "completed" })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "mobile-drawer"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["chat-groups", "sessions"] })
    expect(useSessionStore.getState().sessions[0].status).toBe("completed")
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
