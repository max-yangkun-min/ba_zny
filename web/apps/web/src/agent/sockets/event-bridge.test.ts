import { BladeClient } from "@blade-hq/agent-client"
import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import {
  buildMessageListBlocks,
  snapshotMessageListRenderPlan,
} from "../components/chat/message-list-blocks"
import { isAppDevApplicationPreview } from "../lib/ui-meta"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"
import * as sessionsApi from "../api/sessions"
import { useUiStore } from "../stores/ui-store"
import { registerAppMirrorPopup } from "../../components/app-mirror/popup-registry"
import { AgentSocket } from "./event-bridge"

describe("App Dev preview routing", () => {
  it("只把 URL 预览路由到应用入口", () => {
    expect(
      isAppDevApplicationPreview(
        { resourceUri: "http://localhost:21000", target: "preview", height: 240 },
        true,
      ),
    ).toBe(true)
  })

  it("保留 App Dev 的通用 HTML 预览产物", () => {
    expect(
      isAppDevApplicationPreview(
        { resourceHTML: "<main>报告</main>", target: "preview", height: 240 },
        true,
      ),
    ).toBe(false)
  })
})

function askTurn(status: "cancelled" | "awaiting_answer"): TurnProjection {
  return {
    id: "turn-1",
    sequence: 1,
    turn_id: "turn-1",
    loop_id: "root",
    role: "assistant",
    status: "paused",
    blocks: [],
    tool_calls: [
      {
        id: "ask-1",
        tool_name: "AskUserQuestion",
        display_name: "询问用户",
        arguments: '{"questions":[{"question":"继续吗？","options":[]}]}',
        result: '{"questions":[{"question":"继续吗？","options":[]}]}',
        status,
      },
    ],
  }
}

function fakeClient(
  fetchTurns: (sessionId?: string) => Promise<TurnProjection[]>,
  isRunning = false,
  onTimedEmit?: (
    event: string,
    payload: unknown,
    respond: (error: Error | null, response: unknown) => void,
  ) => boolean | undefined,
  handlers = new Map<string, (...args: unknown[]) => void>(),
): BladeClient {
  const socket = {
    active: false,
    connected: true,
    id: "socket-1",
    io: {
      on: vi.fn(),
    },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    }),
    emit: vi.fn(),
    connect: vi.fn(),
    timeout: vi.fn(() => ({
      emit: (
        event: string,
        payload: unknown,
        callback: (error: Error | null, response: unknown) => void,
      ) => {
        if (onTimedEmit?.(event, payload, callback) === true) return
        callback(
          null,
          event === "chat:send"
            ? { status: "accepted" }
            : { ok: true, is_running: isRunning },
        )
      },
    })),
  }
  return {
    options: { token: "test-token" },
    socket: () => socket,
    requestCommand: BladeClient.prototype.requestCommand,
    sessions: {
      getSession: async (sessionId: string) => ({
        id: sessionId,
        intent: "",
        status: "completed",
        created_at: "2026-07-29T00:00:00Z",
        updated_at: "2026-07-29T00:01:00Z",
        viewer_role: "owner",
      }),
      getSessionTurns: (sessionId: string) => fetchTurns(sessionId),
      getSessionTurnsPage: async (sessionId: string) => ({
        turns: await fetchTurns(sessionId),
        nextBefore: null,
        currentMode: "executing",
      }),
    },
  } as unknown as BladeClient
}

describe("HTML 文件局部编辑预览", () => {
  it("局部编辑保留文件引用，刷新读取完整 HTML 而不是差异片段", () => {
    const sessionId = "session-html-edit-preview"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const socket = new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
    socket.subscribe(sessionId)
    useUiStore.getState().clearArtifacts()
    useUiStore.getState().upsertArtifact({ type: "html", key: "report.html", content: "<p>old</p>" })
    try {
      handlers.get("artifact:updated")?.({
        session_id: sessionId, file_path: "report.html", title: "report.html",
        content_type: "html", content: "", old_string: "old", new_string: "new",
      })
      expect(useUiStore.getState().artifacts).toHaveLength(1)
      expect(useUiStore.getState().artifacts[0]).toMatchObject({
        type: "resource-file", key: "report.html", content: "report.html", bridgeSessionId: sessionId,
      })
      handlers.get("artifact:updated")?.({
        session_id: sessionId, file_path: "notes.md", title: "notes.md",
        content_type: "markdown", content: "", old_string: "old", new_string: "new",
      })
      expect(useUiStore.getState().artifacts.find((target) => target.key === "notes.md"))
        .toMatchObject({ type: "diff", content: "new", oldContent: "old" })
    } finally {
      socket.unsubscribe()
      useUiStore.getState().clearArtifacts()
    }
  })
})

describe("实时任务进度信号", () => {
  it("收到 turn 事件后立即确认客户端已接收", async () => {
    const sessionId = "session-delivery-ack"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const socket = new AgentSocket(
      fakeClient(() => Promise.resolve([]), false, undefined, handlers),
    )
    socket.subscribe(sessionId)
    const acknowledge = vi.fn()

    handlers.get("turn:events")?.(
      {
        session_id: sessionId,
        events: [
          {
            type: "loop:turn",
            payload: { loop_name: "root", turn_id: "turn-1" },
          },
        ],
      },
      acknowledge,
    )

    expect(acknowledge).toHaveBeenCalledOnce()
    socket.unsubscribe()
  })

  it("历史加载建立已完成基线，只有新出现的根 update_plan 才递增且只递增一次", async () => {
    const sessionId = "session-live-plan"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const planTurn: TurnProjection = {
      id: "turn-plan",
      sequence: 1,
      turn_id: "turn-plan",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "plan-1",
          tool_name: "update_plan",
          display_name: "更新任务进度",
          arguments: JSON.stringify({
            plan: [{ step: "验证实时更新", status: "in_progress" }],
          }),
          result: "Plan updated",
          status: "done",
        },
      ],
      model: null,
      usage: null,
      duration_ms: 0,
    }
    useChatStore.getState().setTurns(sessionId, [planTurn])
    const socket = new AgentSocket(fakeClient(async () => [planTurn], false, undefined, handlers))

    socket.subscribe(sessionId)
    await vi.waitFor(() =>
      expect(useChatStore.getState().turns[sessionId]?.[0]?.tool_calls[0]?.id).toBe("plan-1"),
    )
    expect(useChatStore.getState().planRevealRevision[sessionId] ?? 0).toBe(0)

    handlers.get("turn:end")?.({ ...planTurn, session_id: sessionId })
    expect(useChatStore.getState().planRevealRevision[sessionId] ?? 0).toBe(0)

    const newPlanTurn = {
      ...planTurn,
      id: "turn-plan-2",
      turn_id: "turn-plan-2",
      tool_calls: [{ ...planTurn.tool_calls[0], id: "plan-2" }],
    }
    handlers.get("turn:end")?.({ ...newPlanTurn, session_id: sessionId })
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)

    handlers.get("turn:end")?.({ ...newPlanTurn, session_id: sessionId })
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)

    socket.unsubscribe()
    useChatStore.getState().clearMessages(sessionId)
  })

  it("加入房间后的 REST 结果不会吞掉在途的实时任务信号", async () => {
    const sessionId = "session-rest-live-race"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const planTurn: TurnProjection = {
      id: "race-plan-turn",
      sequence: 1,
      turn_id: "race-plan-turn",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "race-plan",
          tool_name: "update_plan",
          display_name: "更新任务进度",
          arguments: JSON.stringify({
            plan: [{ step: "订阅后的实时任务", status: "in_progress" }],
          }),
          result: "Plan updated",
          status: "done",
        },
      ],
      model: null,
      usage: null,
      duration_ms: 0,
    }
    let resolveHistory!: (turns: TurnProjection[]) => void
    const fetchTurns = vi
      .fn<() => Promise<TurnProjection[]>>()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise<TurnProjection[]>((resolve) => {
            resolveHistory = resolve
          }),
      )
    const socket = new AgentSocket(fakeClient(fetchTurns, false, undefined, handlers))

    socket.subscribe(sessionId)
    await vi.waitFor(() => expect(fetchTurns).toHaveBeenCalledTimes(2))
    resolveHistory([planTurn])
    await vi.waitFor(() =>
      expect(useChatStore.getState().turns[sessionId]?.[0]?.tool_calls[0]?.id).toBe("race-plan"),
    )
    expect(useChatStore.getState().planRevealRevision[sessionId] ?? 0).toBe(0)

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "loop:turn",
          payload: { loop_name: "root", turn_id: planTurn.turn_id },
        },
        {
          type: "llm:tool_call:created",
          payload: {
            loop_name: "root",
            id: "race-plan",
            function: {
              name: "update_plan",
              arguments: planTurn.tool_calls[0].arguments,
            },
          },
        },
        {
          type: "tool:result:done",
          payload: {
            loop_name: "root",
            tool_call_id: "race-plan",
            content: "Plan updated",
          },
        },
      ],
    })
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)

    socket.unsubscribe()
    useChatStore.getState().clearMessages(sessionId)
  })

  it("断线重连回放只更新任务基线，随后真正实时的更新才递增", async () => {
    const sessionId = "session-reconnect-plan"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const rawPlanEvents = (id: string) => [
      { type: "loop:turn", payload: { loop_name: "root", turn_id: `${id}-turn` } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id,
          function: {
            name: "update_plan",
            arguments: JSON.stringify({
              plan: [{ step: id, status: "in_progress" }],
            }),
          },
        },
      },
      {
        type: "tool:result:done",
        payload: { loop_name: "root", tool_call_id: id, content: "Plan updated" },
      },
    ]
    let subscribeCount = 0
    useChatStore.getState().setTurns(sessionId, [
      {
        id: "initial-plan-turn",
        sequence: 1,
        turn_id: "initial-plan-turn",
        loop_id: "root",
        role: "assistant",
        status: "completed",
        blocks: [],
        tool_calls: [
          {
            id: "initial-plan",
            tool_name: "update_plan",
            display_name: "更新任务进度",
            arguments: JSON.stringify({
              plan: [{ step: "历史已有任务", status: "in_progress" }],
            }),
            result: "Plan updated",
            status: "done",
          },
        ],
        model: null,
        usage: null,
        duration_ms: 0,
      },
    ])
    const socket = new AgentSocket(
      fakeClient(
        async () => [],
        true,
        (event, _payload, respond) => {
          if (event !== "session:subscribe") return undefined
          subscribeCount += 1
          if (subscribeCount === 1) {
            handlers.get("turn:events")?.({
              session_id: sessionId,
              events: rawPlanEvents("initial-plan"),
              replayed: true,
            })
            handlers.get("turn:events")?.({
              session_id: sessionId,
              events: rawPlanEvents("bootstrap-plan"),
              replayed: true,
            })
          } else if (subscribeCount === 2) {
            handlers.get("turn:events")?.({
              session_id: sessionId,
              events: rawPlanEvents("replayed-plan"),
              replayed: true,
            })
          }
          respond(null, { ok: true, is_running: true })
          return true
        },
        handlers,
      ),
    )

    socket.subscribe(sessionId)
    await vi.waitFor(() => expect(subscribeCount).toBe(1))
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)
    handlers.get("disconnect")?.("transport close")
    socket.subscribe(sessionId)
    await vi.waitFor(() => expect(subscribeCount).toBe(2))
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: rawPlanEvents("replayed-plan"),
    })
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(1)

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: rawPlanEvents("live-plan"),
    })
    expect(useChatStore.getState().planRevealRevision[sessionId]).toBe(2)

    socket.unsubscribe()
    useChatStore.getState().clearMessages(sessionId)
  })
})

describe("AgentSocket session list sync", () => {
  it("回放结束的元数据事件与 chat:end 只校准一次详情", async () => {
    const sessionId = "session-replay-finish"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const oldDetail = { id: sessionId, intent: "回放", status: "running" as const, created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z", replay_state: { status: "replay" as const } }
    const getSession = vi.spyOn(sessionsApi, "getSession").mockResolvedValue({ ...oldDetail, status: "completed", updated_at: "2026-09-23T00:00:00Z" })
    useSessionStore.setState({ sessions: [oldDetail] })
    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:updated")?.({ session_id: sessionId, replay_state: { status: "autonomous" }, followed_by_chat_end: true })
      await Promise.resolve()
      expect(getSession).not.toHaveBeenCalled()

      handlers.get("chat:end")?.({ session_id: sessionId, status: "completed", replayed: true })
      await vi.waitFor(() => expect(useSessionStore.getState().sessions.find((session) => session.id === sessionId)?.updated_at).toBe("2026-09-23T00:00:00Z"))
      expect(getSession).toHaveBeenCalledOnce()
    } finally {
      getSession.mockRestore()
    }
  })

  it("元数据事件用同一次详情响应更新已挂载的详情查询", async () => {
    const sessionId = "session-detail-shared"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const queryClient = new QueryClient()
    const global = globalThis as { __agentQueryClient?: QueryClient }
    const previous = global.__agentQueryClient
    const oldDetail = { id: sessionId, intent: "旧标题", status: "created", created_at: "2026-09-22T00:00:00Z", updated_at: "2026-09-22T00:00:00Z" } as Awaited<ReturnType<typeof sessionsApi.getSession>>
    const newDetail = { ...oldDetail, intent: "新标题", updated_at: "2026-09-23T00:00:00Z" }
    const getSession = vi.spyOn(sessionsApi, "getSession").mockResolvedValue(newDetail)
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    global.__agentQueryClient = queryClient
    queryClient.setQueryData(["session-detail", sessionId], oldDetail)
    let resolveOld!: (value: typeof oldDetail) => void
    const olderQuery = queryClient.fetchQuery({
      queryKey: ["session-detail", sessionId],
      queryFn: () => new Promise<typeof oldDetail>((resolve) => { resolveOld = resolve }),
    }).catch(() => undefined)
    useSessionStore.setState({ sessions: [oldDetail] })
    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:updated")?.({ session_id: sessionId, intent: "新标题" })
      await vi.waitFor(() => expect(queryClient.getQueryData(["session-detail", sessionId])).toEqual(newDetail))
      resolveOld(oldDetail)
      await olderQuery
      expect(queryClient.getQueryData(["session-detail", sessionId])).toEqual(newDetail)
      expect(getSession).toHaveBeenCalledOnce()
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["session-detail", sessionId] })
    } finally {
      global.__agentQueryClient = previous
      getSession.mockRestore()
    }
  })

  it("聊天会话页连接只失效分页缓存，不额外拉取全量会话", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    const originalLocation = (globalThis as { location?: unknown }).location
    ;(globalThis as { location?: unknown }).location = { pathname: "/chat/session-1" }
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("connect")?.()

      await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalled())
      expect(fetchAllSessions).not.toHaveBeenCalled()
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "home-sidebar"],
      })
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "mobile-drawer"],
      })
    } finally {
      ;(globalThis as { location?: unknown }).location = originalLocation
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })

  it("聊天页创建广播在 POST 响应前后都不会重复刷新，远端新会话只刷新分页列表", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalSessions = useSessionStore.getState().sessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    const originalLocation = (globalThis as { location?: unknown }).location
    ;(globalThis as { location?: unknown }).location = { pathname: "/chat/session-local" }
    useSessionStore.setState({
      fetchAllSessions,
      sessions: [{ id: "session-local" } as (typeof originalSessions)[number]],
    })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = {
      invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn(),
    }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:created")?.({ session_id: "session-local" })
      expect(fetchAllSessions).not.toHaveBeenCalled()
      expect(invalidateQueries).not.toHaveBeenCalled()

      handlers.get("session:created")?.({ session_id: "session-remote" })
      await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "home-sidebar"],
      }))
      expect(fetchAllSessions).not.toHaveBeenCalled()

      await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalledTimes(3))
      invalidateQueries.mockClear()
      useSessionStore.getState().registerCreatedSession({
        id: "session-remote",
        intent: "",
        status: "created",
        created_at: "2026-09-23T00:00:00Z",
        updated_at: "2026-09-23T00:00:00Z",
      })
      expect(invalidateQueries).not.toHaveBeenCalled()
    } finally {
      ;(globalThis as { location?: unknown }).location = originalLocation
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions, sessions: originalSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })

  it("其它客户端创建会话后刷新本地列表与 React Query 列表缓存", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:created")?.({ session_id: "session-from-another-client" })

      await vi.waitFor(() => expect(fetchAllSessions).toHaveBeenCalledOnce())
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "home-sidebar"],
      })
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "mobile-drawer"],
      })
    } finally {
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })

  it("首次连接和重连都补拉连接窗口内可能漏掉的新会话", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    const originalLocation = (globalThis as { location?: unknown }).location
    ;(globalThis as { location?: unknown }).location = { pathname: "/ship-attack" }
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("connect")?.()
      await vi.waitFor(() => expect(fetchAllSessions).toHaveBeenCalledOnce())

      handlers.get("connect")?.()
      await vi.waitFor(() => expect(fetchAllSessions).toHaveBeenCalledTimes(2))
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "home-sidebar"],
      })
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["sessions", "mobile-drawer"],
      })
    } finally {
      ;(globalThis as { location?: unknown }).location = originalLocation
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })

  it("一批创建事件到达时合并在途刷新，只追加一次尾随对账", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    let resolveFirstRefresh: () => void = () => undefined
    const firstRefresh = new Promise<void>((resolve) => {
      resolveFirstRefresh = resolve
    })
    const fetchAllSessions = vi
      .fn()
      .mockReturnValueOnce(firstRefresh)
      .mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:created")?.({ session_id: "session-1" })
      handlers.get("session:created")?.({ session_id: "session-2" })
      handlers.get("session:created")?.({ session_id: "session-3" })
      expect(fetchAllSessions).toHaveBeenCalledOnce()

      resolveFirstRefresh()
      await vi.waitFor(() => expect(fetchAllSessions).toHaveBeenCalledTimes(2))
      // Each of the two reconciliations invalidates all three list consumers.
      expect(invalidateQueries).toHaveBeenCalledTimes(6)
      for (const queryKey of [
        ["sessions", "home-sidebar"],
        ["sessions", "mobile-drawer"],
        ["chat-groups"],
      ]) {
        expect(invalidateQueries.mock.calls.filter(([query]) =>
          JSON.stringify(query.queryKey) === JSON.stringify(queryKey)
        )).toHaveLength(2)
      }
    } finally {
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })
})

describe("AgentSocket reconnect recovery", () => {
  it("重连恢复仍被页面订阅的项目房间，不恢复已退出项目", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const client = fakeClient(async () => [], false, undefined, handlers)
    const agentSocket = new AgentSocket(client)
    agentSocket.subscribeAgentBoardProject(42)
    agentSocket.subscribeAgentBoardProject(42)
    agentSocket.subscribeAgentBoardProject(43)
    agentSocket.unsubscribeAgentBoardProject(43)
    const emit = vi.mocked(client.socket().emit)
    emit.mockClear()

    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }
    try {
      handlers.get("connect")?.()
      expect(emit.mock.calls.filter(([event]) => event === "agent-board:project:subscribe"))
        .toEqual([["agent-board:project:subscribe", { project_id: 42 }, expect.any(Function)]])
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: ["agent-board", "project", "42"],
      })
      const joined = emit.mock.calls.find(([event]) => event === "agent-board:project:subscribe")?.[2] as unknown as ((response: { ok: boolean }) => void) | undefined
      joined?.({ ok: true })
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["agent-board", "projects"] })
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["agent-board", "project", "42"],
      })
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: ["agent-board", "project", "43"],
      })
    } finally {
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
      agentSocket.unsubscribeAgentBoardProject(42)
      agentSocket.unsubscribeAgentBoardProject(42)
    }
  })

  it("空闲会话重新订阅后也会恢复等待回答的持久化投影", async () => {
    const sessionId = "session-paused"
    const fetchTurns = vi.fn(async () => [askTurn("awaiting_answer")])
    useChatStore.getState().setTurns(sessionId, [askTurn("cancelled")])
    useChatStore.getState().setStreaming(sessionId, false)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns))
    agentSocket.subscribe(sessionId)

    await vi.waitFor(() => {
      expect(fetchTurns).toHaveBeenCalledWith(sessionId)
      expect(
        useChatStore.getState().turns[sessionId]?.[0]?.tool_calls[0]?.status,
      ).toBe("awaiting_answer")
    })
  })
})

describe("AgentSocket running state recovery", () => {
  it("完成后的交付耗时只更新观测字段，不会重启会话", () => {
    const sessionId = "session-late-delivery"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    useSessionStore.getState().upsertSession({
      id: sessionId,
      intent: "",
      status: "completed",
      created_at: "2026-07-29T00:00:00Z",
      updated_at: "2026-07-29T00:01:00Z",
      viewer_role: "owner",
    })
    useChatStore.getState().setStreaming(sessionId, false)

    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
    handlers.get("turn:timing")?.({
      session_id: sessionId,
      loop_name: "root",
      turn_id: "completed-turn",
      first_token_delivery_ms: 18.5,
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
    expect(
      useSessionStore.getState().sessions.find((session) => session.id === sessionId)?.status,
    ).toBe("completed")
  })

  it("服务端确认空闲后清理残留的流式状态", async () => {
    const sessionId = "session-stale-streaming"
    const fetchTurns = vi.fn(async () => [])
    useChatStore.getState().setStreaming(sessionId, true)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns))
    await expect(agentSocket.refreshRunningState(sessionId)).resolves.toBe(false)

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
    await vi.waitFor(() => expect(fetchTurns).toHaveBeenCalledWith(sessionId))
  })

  it("服务端确认空闲后修复残留的运行状态并保留本地只读角色", async () => {
    const sessionId = "session-stale-running"
    useSessionStore.getState().upsertSession({
      id: sessionId,
      intent: "",
      status: "running",
      created_at: "2026-07-29T00:00:00Z",
      updated_at: "2026-07-29T00:00:00Z",
      viewer_role: "viewer",
    })
    useChatStore.getState().setStreaming(sessionId, false)

    const agentSocket = new AgentSocket(fakeClient(async () => []))
    await expect(agentSocket.refreshRunningState(sessionId)).resolves.toBe(false)

    await vi.waitFor(() => {
      const session = useSessionStore
        .getState()
        .sessions.find((item) => item.id === sessionId)
      expect(session?.status).toBe("completed")
      expect(session?.updated_at).toBe("2026-07-29T00:01:00Z")
      expect(session?.viewer_role).toBe("viewer")
    })
  })

  it("服务端确认仍在运行时保留流式状态", async () => {
    const sessionId = "session-real-streaming"
    const fetchTurns = vi.fn(async () => [])
    useChatStore.getState().setStreaming(sessionId, false)

    const agentSocket = new AgentSocket(fakeClient(fetchTurns, true))
    await expect(agentSocket.refreshRunningState(sessionId)).resolves.toBe(true)

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(true)
    expect(fetchTurns).not.toHaveBeenCalled()
  })

  it("对话整理事件只更新整理卡片并拒绝新消息，不修改回复运行状态", async () => {
    const sessionId = "session-compaction"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    useChatStore.getState().setStreaming(sessionId, false)

    const client = fakeClient(async () => [], false, undefined, handlers)
    const agentSocket = new AgentSocket(client)

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "compaction:start",
          payload: {
            loop_name: "root",
            compaction_id: "cmp-1",
            trigger: "manual",
            tokens_before: 12_000,
          },
        },
      ],
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
    expect(useChatStore.getState().activeCompactions[sessionId]?.status).toBe("streaming")

    await agentSocket.send(sessionId, "整理期间不能发送")
    expect(client.socket().emit).not.toHaveBeenCalledWith("chat:send", expect.anything())
    expect(useChatStore.getState().messages[sessionId]?.at(-1)).toMatchObject({
      role: "error",
      content: expect.stringContaining("正在整理"),
    })

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "compaction:end",
          payload: {
            loop_name: "root",
            compaction_id: "cmp-1",
            trigger: "manual",
            tokens_before: 12_000,
            tokens_after: 4_000,
          },
        },
      ],
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
    expect(useChatStore.getState().activeCompactions[sessionId]).toBeNull()
    expect(useChatStore.getState().turns[sessionId]?.at(-1)).toMatchObject({
      kind: "compaction",
      status: "completed",
      compaction_id: "cmp-1",
    })
  })

  it("收到当前轮会话小结时兜底清理遗漏的流式状态", () => {
    const sessionId = "session-followup-terminal"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    useChatStore.getState().setTurns(sessionId, [
      {
        ...askTurn("cancelled"),
        id: "assistant-1",
        turn_id: "assistant-1",
        role: "assistant",
      },
    ])
    useChatStore.getState().setStreaming(sessionId, true)
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "assistant-1",
            recaption: "已完成",
            suggestions: [],
          },
        },
      ],
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(false)
  })

  it("旧轮会话小结后已有新轮事件时保留流式状态", () => {
    const sessionId = "session-followup-before-next-run"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    useChatStore.getState().setStreaming(sessionId, true)
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "assistant-1",
            recaption: "上一轮已完成",
            suggestions: [],
          },
        },
        {
          type: "user:message",
          payload: { entry_id: "user-2", content: "继续处理" },
        },
      ],
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(true)
  })

  it("新轮已在此前批次启动时忽略单独到达的旧轮会话小结", () => {
    const sessionId = "session-stale-followup-own-batch"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    useChatStore.getState().setTurns(sessionId, [
      {
        ...askTurn("cancelled"),
        id: "user-2",
        turn_id: "user-2",
        role: "user",
      },
    ])
    useChatStore.getState().setStreaming(sessionId, true)
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "assistant-1",
            recaption: "上一轮已完成",
            suggestions: [],
          },
        },
      ],
    })

    expect(useChatStore.getState().isStreaming[sessionId]).toBe(true)
  })

  it("点击整理后立即占位，并在服务端拒绝并发发送时保留消息", async () => {
    const sessionId = "session-pending-compaction"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    let finishCompaction:
      | ((error: Error | null, response: unknown) => void)
      | undefined
    const client = fakeClient(async () => [], false, (event, _payload, respond) => {
      if (event !== "chat:compact") return
      finishCompaction = respond
      return true
    }, handlers)
    const agentSocket = new AgentSocket(client)

    const compaction = agentSocket.compact(sessionId)
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(true)
    await expect(agentSocket.send(sessionId, "不能丢失的草稿")).resolves.toBe(false)
    expect(client.socket().emit).not.toHaveBeenCalledWith("chat:send", expect.anything())

    finishCompaction?.(null, { status: "accepted" })
    await expect(compaction).resolves.toMatchObject({ status: "accepted" })
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(true)
    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [{ type: "compaction:end", payload: {} }],
    })
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(false)
  })

  it("服务端拒绝整理时撤销占位，允许用户再次发送", async () => {
    const sessionId = "session-rejected-compaction"
    let finishCompaction: ((error: Error | null, response: unknown) => void) | undefined
    const client = fakeClient(async () => [], false, (event, _payload, respond) => {
      if (event !== "chat:compact") return
      finishCompaction = respond
      return true
    })
    const agentSocket = new AgentSocket(client)

    const compaction = agentSocket.compact(sessionId)
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(true)
    finishCompaction?.(null, { status: "error", message: "会话正在执行回溯" })
    await expect(compaction).resolves.toMatchObject({ status: "error" })
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(false)
  })

  it.each(["disabled", "skipped", "error"])("整理返回 %s 时释放待处理状态", async (status) => {
    const sessionId = `session-compact-${status}`
    const agentSocket = new AgentSocket(fakeClient(async () => [], false, (event, _payload, respond) => {
      if (event !== "chat:compact") return
      respond(null, { status })
      return true
    }))

    await expect(agentSocket.compact(sessionId)).resolves.toMatchObject({ status })
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(false)
    await expect(agentSocket.compact(sessionId)).resolves.toMatchObject({ status })
  })

  it("服务端确认用户消息时保留乐观消息的渲染 ID", async () => {
    const sessionId = "session-user-message-reconcile"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const agentSocket = new AgentSocket(fakeClient(async () => [], false, undefined, handlers))

    await expect(agentSocket.send(sessionId, "你好")).resolves.toBe(true)
    const optimistic = useChatStore.getState().turns[sessionId]?.at(-1)
    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "user:message",
          payload: { entry_id: "server-user-1", display_content: "你好" },
        },
      ],
    })

    expect(useChatStore.getState().messages[sessionId]?.at(-1)).toMatchObject({
      role: "user",
      entry_id: "server-user-1",
      render_id: optimistic?.turn_id,
      status: "completed",
    })

    handlers.get("turn:events")?.({
      session_id: sessionId,
      events: [
        {
          type: "loop:turn",
          payload: { loop_name: "root", turn_id: "assistant-1" },
        },
      ],
    })
    expect(useChatStore.getState().messages[sessionId]?.[0]).toMatchObject({
      entry_id: "server-user-1",
      render_id: optimistic?.turn_id,
    })
  })

  it("题卡回答也注入乐观用户消息", async () => {
    const sessionId = "session-ask-answer-optimistic"
    const agentSocket = new AgentSocket(fakeClient(async () => [], false))

    await expect(
      agentSocket.send(sessionId, "继续", undefined, {
        tool_call_id: "ask-1",
        selections: { 0: [0] },
        custom: {},
      }),
    ).resolves.toBe(true)

    expect(useChatStore.getState().messages[sessionId]?.at(-1)).toMatchObject({
      role: "user",
      content: "继续",
      entry_id: expect.stringMatching(/^local-user-/),
    })
    expect(useChatStore.getState().askAnswers[sessionId]?.["ask-1"]).toEqual({
      selections: { 0: [0] },
      custom: {},
    })
  })

  it("历史首次确认用户消息时保留乐观渲染 ID", async () => {
    const sessionId = "session-history-user-reconcile"
    const agentSocket = new AgentSocket(fakeClient(async () => [], false))

    await expect(agentSocket.send(sessionId, "你好")).resolves.toBe(true)
    const optimisticTurnId = useChatStore.getState().turns[sessionId]?.at(-1)?.turn_id
    useChatStore.getState().setTurns(sessionId, [
      {
        id: "server-user-1",
        sequence: 1,
        turn_id: "server-user-1",
        loop_id: "root",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: "你好" }],
        tool_calls: [],
        client_request_id: optimisticTurnId?.slice("local-user-".length),
      },
    ])

    expect(useChatStore.getState().messages[sessionId]?.[0]).toMatchObject({
      entry_id: "server-user-1",
      render_id: optimisticTurnId,
    })
  })

  it("服务端把运行中提交改道排队时撤回乐观消息并装上权威快照", async () => {
    const sessionId = "session-queued-send"
    const timedEmits: Array<{ event: string; payload: unknown }> = []
    const client = fakeClient(
      async () => [],
      false,
      (event, payload, respond) => {
        if (event !== "chat:send") return
        timedEmits.push({ event, payload })
        respond(null, {
          status: "queued",
          running: true,
          session_id: sessionId,
          revision: 2,
          paused: false,
          pause_reason: null,
          items: [
            {
              id: "qm_1",
              content: "排队这条",
              position: 0,
              version: 1,
              status: "pending",
              created_at: "2026-09-11T00:00:00Z",
              updated_at: "2026-09-11T00:00:00Z",
            },
          ],
        })
        return true
      },
    )
    const agentSocket = new AgentSocket(client)

    await expect(
      agentSocket.send(sessionId, "排队这条", undefined, undefined, {
        queueWhenRunning: true,
      }),
    ).resolves.toBe(true)

    // 只有声明了 queueWhenRunning 的提交才带这个字段。
    expect(timedEmits[0]?.payload).toMatchObject({
      message: "排队这条",
      queue_when_running: true,
    })
    // 正文只出现在队列面板，不伪装成已发送的聊天记录。
    expect(
      useChatStore.getState().turns[sessionId]?.some((turn) => turn.role === "user"),
    ).toBe(false)
    // 流式标记取自 ack 里的权威运行状态。
    expect(useChatStore.getState().isStreaming[sessionId] ?? false).toBe(true)
    expect(
      useChatStore.getState().queues[sessionId]?.items.map((item) => item.content),
    ).toEqual(["排队这条"])
  })

  it("没有声明 queueWhenRunning 时运行中提交在本地被拒，不发 chat:send", async () => {
    const sessionId = "session-no-opt-in"
    const timedEmits = vi.fn()
    const client = fakeClient(async () => [], true, timedEmits)
    const agentSocket = new AgentSocket(client)

    useChatStore.getState().setStreaming(sessionId, true)
    await expect(agentSocket.send(sessionId, "不声明的提交")).resolves.toBe(false)
    useChatStore.getState().setStreaming(sessionId, false)

    expect(
      timedEmits.mock.calls.filter(([event]) => event === "chat:send"),
    ).toHaveLength(0)
    expect(useChatStore.getState().messages[sessionId]?.at(-1)).toMatchObject({
      role: "error",
    })
  })

  it("上一轮刚结束时提交不会发出 chat:stop", async () => {
    const sessionId = "session-stop-repair"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const timedEmits = vi.fn()
    const client = fakeClient(async () => [], false, timedEmits, handlers)
    const agentSocket = new AgentSocket(client)

    // 上一轮刚结束（3 秒窗口内）→ 队列紧接着起下一轮。
    handlers.get("chat:start")?.({ session_id: sessionId })
    handlers.get("chat:end")?.({ session_id: sessionId, status: "completed" })
    handlers.get("chat:start")?.({ session_id: sessionId })

    await expect(
      agentSocket.send(sessionId, "运行中这条", undefined, undefined, {
        queueWhenRunning: true,
      }),
    ).resolves.toBe(true)

    // 这段"修好上一轮收尾"的等待会发 chat:stop，那会取消正在跑的一轮并暂停队列。
    expect(
      timedEmits.mock.calls.filter(([event]) => event === "chat:stop"),
    ).toHaveLength(0)
  })

  it("用户刚定位过时，运行结束的对账只发一次请求，并按那条发言取窗口", async () => {
    const sessionId = "session-anchor-sync"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const turnsPage = vi.fn(async () => ({
      turns: [],
      nextBefore: null,
      currentMode: "executing" as const,
    }))
    const base = fakeClient(async () => [], false, undefined, handlers)
    const client = {
      ...base,
      sessions: { ...base.sessions, getSessionTurnsPage: turnsPage },
    } as unknown as BladeClient
    new AgentSocket(client)

    // 先让用户定位一次：窗口换成「目标到最新」，首条就是那条发言。
    const located = vi.spyOn(sessionsApi, "getSessionTurnsPage").mockResolvedValue({
      turns: [
        {
          id: "u1",
          sequence: 1,
          turn_id: "u1",
          loop_id: "root",
          role: "user",
          status: "completed",
          blocks: [{ type: "text", content: "问一句" }],
          tool_calls: [],
          model: null,
          usage: null,
          duration_ms: 0,
        },
      ],
      nextBefore: "u1",
      currentMode: "executing",
    })
    await expect(
      useSessionStore.getState().locateHistoryWindow(sessionId, "u1"),
    ).resolves.toBe(true)

    handlers.get("chat:end")?.({ session_id: sessionId, status: "completed" })

    // 对账按**当前窗口第一条发言**取窗口（这条规则同时管运行结束、重连和翻页之后），
    // 而且只发一次：bridge 不能先按"最新一页"发一个请求、再让 store 换成带锚点的那次。
    await vi.waitFor(() => expect(turnsPage).toHaveBeenCalledTimes(1))
    expect(turnsPage).toHaveBeenCalledWith(sessionId, { fromEntryId: "u1" })
    located.mockRestore()
  })

  it("排队 ack 的 running 不会把已经结束的运行重新置为流式中", async () => {
    const sessionId = "session-stale-running-ack"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const heldAcks: Array<() => void> = []
    const client = fakeClient(async () => [], false, (event, _payload, respond) => {
      if (event !== "chat:send") return
      heldAcks.push(() =>
        respond(null, {
          status: "queued",
          running: true,
          session_id: sessionId,
          revision: 6,
          paused: true,
          pause_reason: "user_stop",
          items: [
            {
              id: "qm_10",
              content: "运行中这条",
              position: 0,
              version: 1,
              status: "pending",
              created_at: "2026-09-11T00:00:00Z",
              updated_at: "2026-09-11T00:00:00Z",
            },
          ],
        }),
      )
      return true
    }, handlers)
    const agentSocket = new AgentSocket(client)

    handlers.get("chat:start")?.({ session_id: sessionId })
    const sending = agentSocket.send(sessionId, "运行中这条", undefined, undefined, {
      queueWhenRunning: true,
    })
    await vi.waitFor(() => expect(heldAcks).toHaveLength(1))
    // 服务端判定之后、ack 到达之前，这一轮结束了：ack 里的 running 已经过期。
    handlers.get("chat:end")?.({ session_id: sessionId, status: "interrupted" })
    heldAcks.shift()?.()

    await expect(sending).resolves.toBe(true)

    expect(useChatStore.getState().isStreaming[sessionId] ?? false).toBe(false)
    expect(useChatStore.getState().queues[sessionId]?.paused).toBe(true)
  })

  it.each([false, true])("追加被拒保留当前运行，期间收到终态=%s", async (ended) => {
    const sessionId = "session-rejected-append"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const heldAcks: Array<() => void> = []
    const client = fakeClient(async () => [], false, (event, _payload, respond) => {
      if (event !== "chat:send") return
      heldAcks.push(() => respond(null, { status: "error", message: "追加被拒" }))
      return true
    }, handlers)
    const agentSocket = new AgentSocket(client)
    handlers.get("chat:start")?.({ session_id: sessionId })
    const sending = agentSocket.send(sessionId, "追加草稿", undefined, undefined, {
      queueWhenRunning: true,
    })
    await vi.waitFor(() => expect(heldAcks).toHaveLength(1))
    if (ended) handlers.get("chat:end")?.({ session_id: sessionId, status: "interrupted" })
    heldAcks.shift()?.()
    await expect(sending).resolves.toBe(false)
    expect(useChatStore.getState().isStreaming[sessionId]).toBe(!ended)
    expect(useChatStore.getState().turns[sessionId]?.some((turn) => turn.role === "user")).toBe(false)
  })

  it("服务端未接受发送时回滚乐观消息并返回失败", async () => {
    const sessionId = "session-server-rejected"
    const client = fakeClient(
      async () => [],
      false,
      (event, _payload, respond) => {
        if (event !== "chat:send") return
        respond(null, { status: "error", message: "Session is being compacted" })
        return true
      },
    )
    const agentSocket = new AgentSocket(client)

    await expect(agentSocket.send(sessionId, "不能丢失的草稿")).resolves.toBe(false)
    expect(
      useChatStore.getState().turns[sessionId]?.some((turn) => turn.role === "user"),
    ).toBe(false)
    expect(useChatStore.getState().messages[sessionId]?.at(-1)).toMatchObject({
      role: "error",
      content: "Session is being compacted",
    })
  })
})

describe("AgentSocket session room switching", () => {
  it("离开会话后再次进入会重新加入完整事件房间", async () => {
    const timedEmits = vi.fn()
    const agentSocket = new AgentSocket(fakeClient(async () => [], false, timedEmits))

    agentSocket.subscribe("session-a")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.filter(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-a",
        ),
      ).toHaveLength(1),
    )
    agentSocket.subscribe("session-b")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-b",
        ),
      ).toBe(true),
    )
    agentSocket.subscribe("session-a")

    await vi.waitFor(() => {
      const sessionASubscriptions = timedEmits.mock.calls.filter(
        ([event, payload]) =>
          event === "session:subscribe" &&
          (payload as { session_id?: string }).session_id === "session-a",
      )
      expect(sessionASubscriptions).toHaveLength(2)
      expect(
        sessionASubscriptions.every(
          ([, payload]) =>
            (payload as { event_format?: string; mode?: string }).event_format === "raw" &&
            (payload as { event_format?: string; mode?: string }).mode === undefined,
        ),
      ).toBe(true)
    })
  })

  it("切到轻量模式后重订阅无 token 事件并在 socket 重建后保留", async () => {
    const timedEmits = vi.fn()
    const client = fakeClient(async () => [], false, timedEmits)
    const agentSocket = new AgentSocket(client)

    agentSocket.subscribe("session-lite")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === true,
        ),
      ).toBe(true),
    )

    agentSocket.setStreamTokens(false)

    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === false,
        ),
      ).toBe(true),
    )

    timedEmits.mockClear()
    const rebuiltSocket = new AgentSocket(client)
    rebuiltSocket.subscribe("session-after-rebuild")

    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === false,
        ),
      ).toBe(true),
    )
  })

  it("当前回复结束后才切换 token 订阅", async () => {
    const timedEmits = vi.fn()
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const agentSocket = new AgentSocket(
      fakeClient(async () => [], false, timedEmits, handlers),
    )

    agentSocket.subscribe("session-toggle")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === true,
        ),
      ).toBe(true),
    )
    timedEmits.mockClear()
    handlers.get("chat:start")?.({ session_id: "session-toggle" })

    agentSocket.setStreamTokens(false)
    expect(
      timedEmits.mock.calls.some(
        ([event, payload]) =>
          event === "session:subscribe" &&
          (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === false,
      ),
    ).toBe(false)

    handlers.get("chat:end")?.({
      session_id: "session-toggle",
      status: "completed",
    })

    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === false,
        ),
      ).toBe(true),
    )
  })

  it("当前回复中换会话时新会话使用期望的 token 订阅", async () => {
    const timedEmits = vi.fn()
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const client = fakeClient(async () => [], false, timedEmits, handlers)
    const agentSocket = new AgentSocket(client)
    agentSocket.setStreamTokens(false)

    agentSocket.subscribe("session-lite")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-lite" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === false,
        ),
      ).toBe(true),
    )
    handlers.get("chat:start")?.({ session_id: "session-lite" })

    agentSocket.setStreamTokens(true)
    agentSocket.subscribe("session-full")

    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-full" &&
            (payload as { internal_stream_tokens?: boolean }).internal_stream_tokens === true,
        ),
      ).toBe(true),
    )
  })

  it("新用户消息进入列表后不再显示回答整理", () => {
    const assistant = {
      ...askTurn("cancelled"),
      post_chat_followup: {
        assistant_entry_id: "assistant-1",
        recaption: "已经完成",
        suggestions: ["继续一", "继续二", "继续三"],
        feedback_eligible: true,
        feedback_scope: "latest_result" as const,
      },
    }
    const user: TurnProjection = {
      ...askTurn("cancelled"),
      id: "user-1",
      turn_id: "user-1",
      sequence: 2,
      role: "user",
    }

    expect(latestPostChatFollowup([assistant])).toEqual(
      assistant.post_chat_followup,
    )
    expect(latestPostChatFollowup([assistant, user])).toBeNull()
  })
})

describe("历史经验完成态保留", () => {
  it("完成投影和历史同步缺少字段时保留已收到的经验引用", () => {
    const sessionId = "session-memory-refs"
    const streaming: TurnProjection = {
      ...askTurn("cancelled"),
      id: "memory-turn",
      turn_id: "memory-turn",
      status: "streaming",
      memory_refs: [
        { id: 7, content_preview: "保留这条经验", skill_name: "报告分析" },
      ],
    }
    const completed: TurnProjection = {
      ...streaming,
      status: "completed",
      memory_refs: null,
    }

    useChatStore.getState().setTurns(sessionId, [streaming])
    useChatStore.getState().upsertTurn(sessionId, completed)
    expect(useChatStore.getState().turns[sessionId][0].memory_refs).toEqual(
      streaming.memory_refs,
    )

    useChatStore.getState().setTurns(sessionId, [completed])
    expect(useChatStore.getState().turns[sessionId][0].memory_refs).toEqual(
      streaming.memory_refs,
    )
  })
})

describe("流式与历史加载渲染等价", () => {
  it("setTurns 与 upsertTurn/applyTurnPatch 生成相同消息和 render plan", () => {
    const historySessionId = "session-render-history"
    const streamingSessionId = "session-render-streaming"
    const userTurn: TurnProjection = {
      id: "user-1",
      sequence: 1,
      turn_id: "user-1",
      loop_id: "root",
      role: "user",
      status: "completed",
      blocks: [{ type: "text", content: "请给出方案" }],
      tool_calls: [],
    }
    const completedAssistant: TurnProjection = {
      id: "assistant-1",
      sequence: 3,
      turn_id: "assistant-1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [{ type: "text", content: "这是最终方案" }],
      tool_calls: [
        {
          id: "exit-plan-1",
          tool_name: "ExitPlanMode",
          display_name: "结束规划",
          arguments: "{}",
          status: "done",
          result: "ok",
        },
      ],
    }
    const planningExit: TurnProjection = {
      id: "planning-exit",
      sequence: 4,
      turn_id: "planning-exit",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [
        {
          type: "mode_change",
          content: { from: "planning", to: "executing" },
        },
      ],
      tool_calls: [],
    }

    useChatStore
      .getState()
      .setTurns(historySessionId, [userTurn, completedAssistant, planningExit])

    useChatStore.getState().upsertTurn(streamingSessionId, userTurn)
    useChatStore.getState().upsertTurn(streamingSessionId, {
      ...completedAssistant,
      sequence: 2,
      status: "streaming",
      blocks: [{ type: "text", content: "这是" }],
      tool_calls: [],
    })
    useChatStore.getState().applyTurnPatch(streamingSessionId, {
      sequence: completedAssistant.sequence,
      turn_id: completedAssistant.turn_id,
      loop_id: completedAssistant.loop_id,
      patch_type: "sync",
      data: { turn: completedAssistant },
    })
    useChatStore.getState().upsertTurn(streamingSessionId, planningExit)

    const historyState = useChatStore.getState()
    const historyMessages = historyState.messages[historySessionId]
    const streamingMessages = historyState.messages[streamingSessionId]
    expect(streamingMessages).toEqual(historyMessages)

    const historyPlan = buildMessageListBlocks({
      messages: historyMessages,
      agentLoopNames: new Set(Object.keys(historyState.agentLoops[historySessionId] ?? {})),
      sessionIsStreaming: false,
    })
    const streamingPlan = buildMessageListBlocks({
      messages: streamingMessages,
      agentLoopNames: new Set(Object.keys(historyState.agentLoops[streamingSessionId] ?? {})),
      sessionIsStreaming: false,
    })
    expect(snapshotMessageListRenderPlan(streamingPlan)).toEqual(
      snapshotMessageListRenderPlan(historyPlan),
    )
  })
})

describe("chrome shutdown 不该把右侧面板拽回浏览器标签", () => {
  it("chrome shutdown 不触发面板跳转，其它 chrome 命令只提示未读", () => {
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")

    const shutdownTurn: TurnProjection = {
      id: "turn-shutdown",
      sequence: 1,
      turn_id: "turn-shutdown",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-shutdown",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"chrome shutdown --confirm"}',
          status: "done",
        },
      ],
    }
    agentSocket._applyProjectionSideEffects("session-shutdown-panel", shutdownTurn)

    // 正准备关浏览器，面板不该被这条命令自己重新拽出来——不然镜像流一连上
    // viewers 又变回 >0，关闭这个动作实际就没生效（这正是触发这次改动的 bug）。
    expect(useUiStore.getState().activeRightTab).toBe("situation")

    const openTurn: TurnProjection = {
      ...shutdownTurn,
      id: "turn-open",
      turn_id: "turn-open",
      tool_calls: [
        {
          id: "call-open",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"chrome open http://localhost:3000"}',
          status: "done",
        },
      ],
    }
    agentSocket._applyProjectionSideEffects("session-shutdown-panel", openTurn)

    // 对照组：普通浏览器操作仍然提示未读，不能被这次改动误伤。
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })

  // 复合命令：shutdown 之外还带着别的浏览器动作时，不能把整条命令当纯 shutdown
  // 抑制掉面板跳转——后半段的 `chrome new` 才是这次工具调用真正要看的东西。
  it("shutdown 之外还有别的浏览器动作的复合命令仍提示未读", () => {
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")

    const compositeTurn: TurnProjection = {
      id: "turn-composite",
      sequence: 1,
      turn_id: "turn-composite",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-composite",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"chrome shutdown && chrome new http://localhost:3000"}',
          status: "done",
        },
      ],
    }
    agentSocket._applyProjectionSideEffects("session-composite-panel", compositeTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })

  // 复现了 Codex review 抓到的真实 bug：工具调用参数是流式到达的，前半段单看
  // 可能刚好是一条完整的纯 chrome shutdown（比如后面还要接 && chrome new ...
  // 但还没流到）。旧实现在命中 shutdown 分支之前就先标了去重，等参数继续流到
  // 变成复合命令时，后续调用会被去重提前拦掉，永远评估不到最新参数——同一条
  // 最终命令，历史一次性加载（上面那个用例）会跳转，流式却不会，违反"流式与
  // 历史必须产生相同结果"这条不变量。
  it("流式参数从纯 shutdown 增量变成复合命令时也要提示未读（不能被过早的去重拦住）", () => {
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")

    const makeTurn = (args: string): TurnProjection => ({
      id: "turn-streaming-composite",
      sequence: 1,
      turn_id: "turn-streaming-composite",
      loop_id: "root",
      role: "assistant",
      status: "streaming",
      blocks: [],
      tool_calls: [
        {
          id: "call-streaming-composite",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: args,
          status: "streaming",
        },
      ],
    })

    // 第一次到达的增量参数恰好是一条完整、可解析的纯 shutdown：不该跳转，这一步是对的。
    agentSocket._applyProjectionSideEffects(
      "session-streaming-composite",
      makeTurn('{"command":"chrome shutdown"}'),
    )
    expect(useUiStore.getState().activeRightTab).toBe("situation")

    // 参数继续流入，变成复合命令：这次必须提示未读，不能因为上一步的判断被去重拦住。
    agentSocket._applyProjectionSideEffects(
      "session-streaming-composite",
      makeTurn('{"command":"chrome shutdown && chrome new http://localhost:3000"}'),
    )
    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("browser")
  })
})

describe("电脑镜像独立窗口已打开时不抢面板标签", () => {
  it("computer launch 命中时，已登记的独立窗口应阻止面板自动跳转到 app-mirror", () => {
    // 独立窗口（AppMirrorViewer「新窗口打开」，见 popup-registry.ts）和面板标签
    // 是两块完全独立的画面：用户已经在独立窗口里围观时，agent 再调用一次
    // computer launch 不该把用户当前正看着的面板标签（这里用 "situation" 代表
    // 任意非 app-mirror 标签）拽走。
    const sessionId = "session-app-mirror-popup"
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")
    registerAppMirrorPopup(sessionId, { closed: false } as unknown as Window)

    const launchTurn: TurnProjection = {
      id: "turn-computer-launch",
      sequence: 1,
      turn_id: "turn-computer-launch",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-computer-launch",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"computer launch --exec /opt/apps/afsim/bin/warlock.sh"}',
          status: "done",
          // 判定唯一认输出里的成功标记（见 agent-computer-command.ts）——这两条
          // 用例要测的是"独立窗口开没开"这条逻辑本身，必须先让 launch 本身被
          // 判定为真的成功，不能让它在更早的 outcome==="failed" 分支就短路
          // 返回，那样测的就不是这两条用例名字里说的场景了。
          result: JSON.stringify({
            exit_code: 0,
            output: "已启动 /opt/apps/afsim/bin/warlock.sh（display=:99, 1920x1080）。用 screenshot 确认画面。",
          }),
        },
      ],
    }
    agentSocket._applyProjectionSideEffects(sessionId, launchTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
  })

  it("没有独立窗口时，computer launch 只标记 app-mirror 未读（对照组）", () => {
    const sessionId = "session-app-mirror-no-popup"
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")

    const launchTurn: TurnProjection = {
      id: "turn-computer-launch-no-popup",
      sequence: 1,
      turn_id: "turn-computer-launch-no-popup",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-computer-launch-no-popup",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"computer launch --exec /opt/apps/afsim/bin/warlock.sh"}',
          status: "done",
          // 判定唯一认输出里的成功标记（见 agent-computer-command.ts）——这两条
          // 用例要测的是"独立窗口开没开"这条逻辑本身，必须先让 launch 本身被
          // 判定为真的成功，不能让它在更早的 outcome==="failed" 分支就短路
          // 返回，那样测的就不是这两条用例名字里说的场景了。
          result: JSON.stringify({
            exit_code: 0,
            output: "已启动 /opt/apps/afsim/bin/warlock.sh（display=:99, 1920x1080）。用 screenshot 确认画面。",
          }),
        },
      ],
    }
    agentSocket._applyProjectionSideEffects(sessionId, launchTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("app-mirror")
  })
})

describe("computer launch 只有真的启动成功才展示/跳转电脑镜像面板", () => {
  // 真实存在的坑（Codex review 指出）：可执行文件缺失、不可执行、启动后
  // 随即退出这些 appmirrord 侧的失败，Bash 工具调用本身仍然是 status:"done"
  // （工具的职责是"跑完这条命令"，命令自己返回非零退出码不算工具调用失败），
  // 早期实现只看参数命中 `computer launch` 就展示/跳转，不看这条调用最终
  // 是不是真的成功——会把用户带到一个连不上任何画面的空面板。

  it("Bash 调用还在跑（status 非终态）时不展示，不占用去重集合", () => {
    const sessionId = "session-app-mirror-pending"
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")
    useUiStore.setState({ rightPanelUnreadTabs: [] })

    const pendingTurn: TurnProjection = {
      id: "turn-computer-launch-pending",
      sequence: 1,
      turn_id: "turn-computer-launch-pending",
      loop_id: "root",
      role: "assistant",
      status: "streaming",
      blocks: [],
      tool_calls: [
        {
          id: "call-computer-launch-pending",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"computer launch --exec /opt/apps/afsim/bin/warlock.sh"}',
          status: "pending",
        },
      ],
    }
    agentSocket._applyProjectionSideEffects(sessionId, pendingTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("app-mirror")

    // 状态更新为成功之后（同一个 tool_call.id），应该正常提示未读——验证
    // 还在跑的那一次调用没有被误标成"已处理"，挡住后续真正成功时的展示。
    const succeededTurn: TurnProjection = {
      ...pendingTurn,
      status: "completed",
      tool_calls: [
        {
          ...pendingTurn.tool_calls[0],
          status: "done",
          // 判定唯一认的是这行成功标记（见 agent-computer-command.ts），不
          // 再有"没有 result 就当成功"这种退回——构造真实的成功输出，不能
          // 只留 status:"done" 空着就指望它被判成功。
          result: JSON.stringify({
            exit_code: 0,
            output: "已启动 /opt/apps/afsim/bin/warlock.sh（display=:99, 1920x1080）。用 screenshot 确认画面。",
          }),
        },
      ],
    }
    agentSocket._applyProjectionSideEffects(sessionId, succeededTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("app-mirror")
  })

  it("exec 不存在/不可执行/启动后随即退出（result.exit_code 非零）时不展示面板", () => {
    const sessionId = "session-app-mirror-failed"
    const agentSocket = new AgentSocket(fakeClient(async () => [])) as unknown as {
      _applyProjectionSideEffects: (sessionId: string, turn: TurnProjection) => void
    }
    useUiStore.getState().setRightPanelAutoJump(true)
    useUiStore.getState().setActiveRightTab("situation")
    useUiStore.setState({ rightPanelUnreadTabs: [] })

    const failedTurn: TurnProjection = {
      id: "turn-computer-launch-failed",
      sequence: 1,
      turn_id: "turn-computer-launch-failed",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-computer-launch-failed",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: '{"command":"computer launch --exec /opt/apps/missing/bin/foo"}',
          status: "done",
          result: JSON.stringify({ exit_code: 1, output: "拉起目标应用失败" }),
        },
      ],
    }
    agentSocket._applyProjectionSideEffects(sessionId, failedTurn)

    expect(useUiStore.getState().activeRightTab).toBe("situation")
    expect(useUiStore.getState().rightPanelUnreadTabs).not.toContain("app-mirror")
  })
})

describe("会话消息队列命令", () => {
  function queueItem(id: string, content: string) {
    return {
      id,
      content,
      position: 0,
      version: 1,
      status: "pending" as const,
      created_at: "2026-09-10T00:00:00Z",
      updated_at: "2026-09-10T00:00:00Z",
    }
  }

  it("conflict ack 用 ack 里的服务端快照刷新本地队列", async () => {
    const sessionId = "session-queue-conflict"
    useChatStore.setState({ queues: {} })
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const socket = new AgentSocket(
      fakeClient(
        () => Promise.resolve([]),
        false,
        (event, _payload, respond) => {
          if (event !== "chat:append") return undefined
          respond(null, {
            status: "conflict",
            message: "该消息已开始执行",
            session_id: sessionId,
            revision: 7,
            paused: true,
            pause_reason: "user_stop",
            items: [queueItem("item-1", "排队中的消息")],
          })
          return true
        },
        handlers,
      ),
    )

    const result = await socket.queueMessage(sessionId, "排队这条")

    expect(result.ok).toBe(false)
    expect(result.conflict).toBe(true)
    expect(result.message).toBe("该消息已开始执行")
    const applied = useChatStore.getState().queues[sessionId]
    expect(applied?.revision).toBe(7)
    expect(applied?.paused).toBe(true)
    expect(applied?.items.map((item) => item.id)).toEqual(["item-1"])
  })

  it("入队传输失败后用同一个 client_request_id 重试一次", async () => {
    const sessionId = "session-queue-retry"
    useChatStore.setState({ queues: {} })
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const requestIds: string[] = []
    let attempts = 0
    const socket = new AgentSocket(
      fakeClient(
        () => Promise.resolve([]),
        false,
        (event, payload, respond) => {
          if (event !== "chat:append") return undefined
          attempts += 1
          requestIds.push(String((payload as { client_request_id?: string }).client_request_id))
          if (attempts === 1) {
            respond(new Error("timeout"), undefined)
            return true
          }
          respond(null, {
            status: "ok",
            session_id: sessionId,
            revision: 2,
            paused: false,
            pause_reason: null,
            items: [queueItem("item-2", "排队这条")],
          })
          return true
        },
        handlers,
      ),
    )

    const result = await socket.queueMessage(sessionId, "排队这条")

    expect(attempts).toBe(2)
    expect(requestIds[0]).toBeTruthy()
    // 幂等键必须复用，否则重试会在服务端制造第二条等待消息。
    expect(requestIds[1]).toBe(requestIds[0])
    expect(result.ok).toBe(true)
    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(2)
  })

  it("chat:queue:updated 广播忽略旧 revision 与不合法载荷", () => {
    const sessionId = "session-queue-broadcast"
    useChatStore.setState({ queues: {} })
    const handlers = new Map<string, (...args: unknown[]) => void>()
    new AgentSocket(fakeClient(() => Promise.resolve([]), false, undefined, handlers))
    const broadcast = handlers.get("chat:queue:updated")
    expect(broadcast).toBeTypeOf("function")

    broadcast?.({ session_id: sessionId, revision: 4, paused: false, pause_reason: null, items: [] })
    broadcast?.({
      session_id: sessionId,
      revision: 2,
      paused: false,
      pause_reason: null,
      items: [queueItem("stale", "旧快照")],
    })
    broadcast?.({ session_id: sessionId, revision: 9, paused: "no", items: [] })

    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(4)
    expect(useChatStore.getState().queues[sessionId]?.items).toEqual([])
  })
})

describe("生成速度只在请求完成后刷新", () => {
  it("delta 不取统计，完成批只失效一次，重放不触发", () => {
    const sessionId = "stats-settlement"
    const handlers = new Map<string, (...args: unknown[]) => void>()
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const global = globalThis as { __agentQueryClient?: unknown }
    const previous = global.__agentQueryClient
    global.__agentQueryClient = { invalidateQueries, getQueriesData: vi.fn().mockReturnValue([]), setQueriesData: vi.fn() }
    const done = { type: "llm:response:done", payload: { loop_name: "root", usage: { completion_tokens: 100 } } }
    try {
      handlers.get("turn:events")?.({ session_id: sessionId, events: [
        { type: "llm:content:delta", payload: { content: "你好".repeat(500) } },
      ] })
      expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["session-stats", sessionId] })
      handlers.get("turn:events")?.({ session_id: sessionId, events: [done, done] })
      expect(invalidateQueries.mock.calls.filter(([arg]) => arg.queryKey?.[0] === "session-stats")).toHaveLength(1)
      invalidateQueries.mockClear()
      handlers.get("turn:events")?.({ session_id: sessionId, replayed: true, events: [done] })
      handlers.get("turn:events")?.({ session_id: sessionId, events: [{ ...done, payload: { ...done.payload, replayed: true } }] })
      expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["session-stats", sessionId] })
    } finally {
      global.__agentQueryClient = previous
    }
  })
})


describe("host command transport", () => {
  it("routes follow-ups and AskUser answers through the host gate", async () => {
    const client = fakeClient(async () => [])
    const transport = vi.fn(async () => ({ status: "accepted" }))
    client.options.commandTransport = transport
    const socket = new AgentSocket(client)
    for (const answer of [undefined, { tool_call_id: "ask", selections: {}, custom: { "0": "确认" } }]) {
      const id = answer ? "host-answer" : "host-followup"
      useChatStore.getState().setStreaming(id, false)
      await expect(socket.send(id, "继续", "executing", answer)).resolves.toBe(true)
      expect(transport).toHaveBeenLastCalledWith("chat:send", expect.objectContaining({ session_id: id, askuser_answer: answer }), expect.any(Function))
    }
  })
})
