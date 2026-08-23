import type { BladeClient } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import {
  buildMessageListBlocks,
  snapshotMessageListRenderPlan,
} from "../components/chat/message-list-blocks"
import { isAppDevApplicationPreview } from "../lib/ui-meta"
import {
  resetAnalyticsForTests,
  setAnalyticsClient,
  setSessionAnalyticsContext,
} from "../lib/analytics"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"
import { useUiStore } from "../stores/ui-store"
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
  fetchTurns: () => Promise<TurnProjection[]>,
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
    sessions: {
      getSession: async (sessionId: string) => ({
        id: sessionId,
        intent: "",
        status: "completed",
        created_at: "2026-07-29T00:00:00Z",
        updated_at: "2026-07-29T00:01:00Z",
        viewer_role: "owner",
      }),
      getSessionTurns: fetchTurns,
    },
  } as unknown as BladeClient
}

describe("AgentSocket session list sync", () => {
  it("其它客户端创建会话后刷新本地列表与 React Query 列表缓存", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined)
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const originalFetchAllSessions = useSessionStore.getState().fetchAllSessions
    const originalQueryClient = (globalThis as { __agentQueryClient?: unknown }).__agentQueryClient
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries }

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
    useSessionStore.setState({ fetchAllSessions })
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries }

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
    ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = { invalidateQueries }

    try {
      new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
      handlers.get("session:created")?.({ session_id: "session-1" })
      handlers.get("session:created")?.({ session_id: "session-2" })
      handlers.get("session:created")?.({ session_id: "session-3" })
      expect(fetchAllSessions).toHaveBeenCalledOnce()

      resolveFirstRefresh()
      await vi.waitFor(() => expect(fetchAllSessions).toHaveBeenCalledTimes(2))
      expect(invalidateQueries).toHaveBeenCalledTimes(4)
    } finally {
      useSessionStore.setState({ fetchAllSessions: originalFetchAllSessions })
      ;(globalThis as { __agentQueryClient?: unknown }).__agentQueryClient = originalQueryClient
    }
  })
})

describe("AgentSocket reconnect recovery", () => {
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

describe("AgentSocket product analytics", () => {
  it("实时与断线补数共用 run/message 去重键和软件工厂上下文", () => {
    resetAnalyticsForTests()
    const capture = vi.fn()
    setAnalyticsClient({ capture })
    setSessionAnalyticsContext("factory-session", {
      surface: "software_factory",
      projectId: 42,
    })
    const handlers = new Map<string, (...args: unknown[]) => void>()
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))

    handlers.get("chat:start")?.({
      session_id: "factory-session",
      chat_run_id: "run-1",
    })
    handlers.get("turn:events")?.({
      session_id: "factory-session",
      events: [
        {
          id: "raw-start",
          type: "chat:start",
          payload: { chat_run_id: "run-1" },
        },
        {
          id: "raw-user",
          type: "user:message",
          payload: { entry_id: "user-1", chat_run_id: "run-1" },
        },
        {
          id: "raw-end",
          type: "chat:end",
          payload: { chat_run_id: "run-1", status: "completed", duration_ms: 15_000 },
        },
      ],
    })
    handlers.get("chat:end")?.({
      session_id: "factory-session",
      chat_run_id: "run-1",
      status: "completed",
      duration_ms: 15_000,
    })

    expect(capture.mock.calls.map(([name]) => name)).toEqual([
      "chat_run_started",
      "message_persisted",
      "chat_run_completed",
    ])
    expect(capture).toHaveBeenCalledWith("chat_run_completed", {
      surface: "software_factory",
      session_id: "factory-session",
      project_id: 42,
      chat_run_id: "run-1",
      status: "completed",
      duration_bucket: "10s_to_1m",
    })
    resetAnalyticsForTests()
  })
})

describe("AgentSocket running state recovery", () => {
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
    let finishCompaction:
      | ((error: Error | null, response: unknown) => void)
      | undefined
    const client = fakeClient(
      async () => [],
      false,
      (event, _payload, respond) => {
        if (event !== "chat:compact") return
        finishCompaction = respond
        return true
      },
    )
    const agentSocket = new AgentSocket(client)

    const compaction = agentSocket.compact(sessionId)
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(true)
    await expect(agentSocket.send(sessionId, "不能丢失的草稿")).resolves.toBe(false)
    expect(client.socket().emit).not.toHaveBeenCalledWith("chat:send", expect.anything())

    finishCompaction?.(null, { status: "completed" })
    await expect(compaction).resolves.toMatchObject({ status: "completed" })
    expect(useChatStore.getState().pendingCompactions[sessionId]).toBe(false)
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
      },
    ])

    expect(useChatStore.getState().messages[sessionId]?.[0]).toMatchObject({
      entry_id: "server-user-1",
      render_id: optimisticTurnId,
    })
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
    agentSocket.subscribe("session-b")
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

  it("切到轻量模式后为当前会话重新订阅无 token 事件", async () => {
    const timedEmits = vi.fn()
    const agentSocket = new AgentSocket(fakeClient(async () => [], false, timedEmits))

    agentSocket.subscribe("session-lite")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { stream_tokens?: boolean }).stream_tokens === true,
        ),
      ).toBe(true),
    )

    agentSocket.setStreamTokens(false)

    expect((agentSocket as unknown as { client: BladeClient }).client.options.streamTokens).toBe(
      false,
    )

    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { stream_tokens?: boolean }).stream_tokens === false,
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
            (payload as { stream_tokens?: boolean }).stream_tokens === true,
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
          (payload as { stream_tokens?: boolean }).stream_tokens === false,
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
            (payload as { stream_tokens?: boolean }).stream_tokens === false,
        ),
      ).toBe(true),
    )
  })

  it("当前回复中换会话时新会话使用期望的 token 订阅", async () => {
    const timedEmits = vi.fn()
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const client = fakeClient(async () => [], false, timedEmits, handlers)
    client.options.streamTokens = false
    const agentSocket = new AgentSocket(client)

    agentSocket.subscribe("session-lite")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-lite" &&
            (payload as { stream_tokens?: boolean }).stream_tokens === false,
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
            (payload as { stream_tokens?: boolean }).stream_tokens === true,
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
  it("chrome shutdown 不触发面板跳转，其它 chrome 命令照常跳转", () => {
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

    // 对照组：普通浏览器操作还是要正常跳转过去，不能被这次改动误伤。
    expect(useUiStore.getState().activeRightTab).toBe("browser")
  })

  // 复合命令：shutdown 之外还带着别的浏览器动作时，不能把整条命令当纯 shutdown
  // 抑制掉面板跳转——后半段的 `chrome new` 才是这次工具调用真正要看的东西。
  it("shutdown 之外还有别的浏览器动作的复合命令照常跳转", () => {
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

    expect(useUiStore.getState().activeRightTab).toBe("browser")
  })

  // 复现了 Codex review 抓到的真实 bug：工具调用参数是流式到达的，前半段单看
  // 可能刚好是一条完整的纯 chrome shutdown（比如后面还要接 && chrome new ...
  // 但还没流到）。旧实现在命中 shutdown 分支之前就先标了去重，等参数继续流到
  // 变成复合命令时，后续调用会被去重提前拦掉，永远评估不到最新参数——同一条
  // 最终命令，历史一次性加载（上面那个用例）会跳转，流式却不会，违反"流式与
  // 历史必须产生相同结果"这条不变量。
  it("流式参数从纯 shutdown 增量变成复合命令时也要跳转（不能被过早的去重拦住）", () => {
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

    // 参数继续流入，变成复合命令：这次必须跳转，不能因为上一步的判断被去重拦住。
    agentSocket._applyProjectionSideEffects(
      "session-streaming-composite",
      makeTurn('{"command":"chrome shutdown && chrome new http://localhost:3000"}'),
    )
    expect(useUiStore.getState().activeRightTab).toBe("browser")
  })
})
