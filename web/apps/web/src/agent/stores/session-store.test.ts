// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as sessionsApi from "../api/sessions"
import type { SessionInfo } from "../schemas/session"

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
    expect(useSessionStore.getState().sessions[0].status).toBe("running")
  })

  it("每次状态变化都失效，等待输入/结束态也不例外", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "waiting_for_input")
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")

    expect(invalidateSpy).toHaveBeenCalledTimes(2)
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
