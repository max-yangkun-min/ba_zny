import type { BladeClient } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../schemas/projection"
import { isAppDevApplicationPreview } from "../lib/ui-meta"
import {
  latestPostChatFollowup,
  useChatStore,
} from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"
import { useUiStore } from "../stores/ui-store"
import { AgentSocket } from "./event-bridge"

describe("App Dev preview routing", () => {
  it("应用工作区模式由共享 UI 状态统一控制", () => {
    useUiStore.getState().setAppWorkspaceMode("access")
    expect(useUiStore.getState().appWorkspaceMode).toBe("access")

    useUiStore.getState().setAppWorkspaceMode("experience")
    expect(useUiStore.getState().appWorkspaceMode).toBe("experience")
  })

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
  onTimedEmit?: (event: string, payload: unknown) => void,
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
        onTimedEmit?.(event, payload)
        callback(null, { ok: true, is_running: isRunning })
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

  it("新用户消息进入列表后不再显示回答整理", () => {
    const assistant = {
      ...askTurn("cancelled"),
      post_chat_followup: {
        assistant_entry_id: "assistant-1",
        recaption: "已经完成",
        suggestions: ["继续一", "继续二", "继续三"],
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
