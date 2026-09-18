import type { BladeClient } from "@blade-hq/agent-client"
import type { TurnProjection } from "../schemas/projection"
import { describe, expect, it, vi } from "vitest"
import { useChatStore } from "../stores/chat-store"
import { AgentSocket } from "./event-bridge"
import { notifyTaskEvent } from "./task-notification"
vi.mock("./task-notification", async () => ({
  ...(await vi.importActual("./task-notification")),
  notifyTaskEvent: vi.fn(),
}))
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

describe("任务提醒链路", () => {
  it.each([true, false])("切走会话保留完成提醒，不依赖前台生成状态 %s", async (streaming) => {
    const timedEmits = vi.fn()
    const client = fakeClient(async () => [], false, timedEmits)
    const agentSocket = new AgentSocket(client)
    const rawEmit = (client.socket() as unknown as { emit: ReturnType<typeof vi.fn> }).emit

    agentSocket.subscribe("session-a")
    await vi.waitFor(() =>
      expect(
        timedEmits.mock.calls.some(
          ([event, payload]) =>
            event === "session:subscribe" &&
            (payload as { session_id?: string }).session_id === "session-a",
        ),
      ).toBe(true),
    )

    const prevStreaming = useChatStore.getState().isStreaming
    useChatStore.setState({ isStreaming: { ...prevStreaming, "session-a": streaming } })
    try {
      agentSocket.subscribe("session-b")
      expect(rawEmit.mock.calls.some(([event]) => event === "session:unsubscribe")).toBe(false)
      await vi.waitFor(() =>
        expect(
          rawEmit.mock.calls.some(
            ([event, payload]) =>
              event === "session:subscribe" &&
              (payload as { session_id?: string; mode?: string }).session_id === "session-a" &&
              (payload as { mode?: string }).mode === "status",
          ),
        ).toBe(true),
      )
    } finally {
      useChatStore.setState({ isStreaming: prevStreaming })
    }
  })

  it("子智能体、后台任务和系统状态都不触发任务提醒", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
    const onNotification = handlers.get("system:notification")
    expect(onNotification).toBeDefined()

    vi.mocked(notifyTaskEvent).mockClear()
    onNotification?.({
      session_id: "s1",
      notification_type: "workspace_change",
      status: "done",
      title: "已切换工作目录",
    })
    onNotification?.({
      session_id: "s1",
      notification_type: "agent:start",
      status: "done",
      title: "子智能体开始",
    })
    onNotification?.({
      session_id: "s1",
      notification_type: "scenario:init_script_failed",
      status: "error",
      title: "初始化脚本执行失败，已跳过",
    })
    expect(notifyTaskEvent).not.toHaveBeenCalled()

    onNotification?.({
      session_id: "s1",
      notification_type: "agent:end",
      status: "done",
      title: "子智能体完成",
    })
    onNotification?.({
      session_id: "s1",
      notification_type: "bg:tasks_completed",
      status: "done",
      title: "后台任务完成",
    })
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  })
})

it("回放终态更新会话状态但不弹出完成提醒", () => {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
  vi.mocked(notifyTaskEvent).mockClear()
  handlers.get("chat:end")?.({ session_id: "replay-session", status: "completed", replayed: true })
  expect(notifyTaskEvent).not.toHaveBeenCalled()
})

it.each(["paused", "cancelled", "interrupted", "completed", "failed"])("实时投影保留子任务 %s 但不发提醒", (runStatus) => {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
  vi.mocked(notifyTaskEvent).mockClear()
  handlers.get("turn:events")?.({ session_id: "child-session", events: [{type:"agent:end",payload:{loop_name:"child",ok:true,run_status:runStatus}}] })
  expect(notifyTaskEvent).not.toHaveBeenCalled()
})

it("其他面板附加当前会话时不降级完整订阅", () => {
  const client = fakeClient(async () => [])
  const socket = new AgentSocket(client)
  socket.subscribe("visible-session")
  const emit = client.socket().emit as unknown as ReturnType<typeof vi.fn>
  emit.mockClear()
  socket.attachSession("visible-session")
  expect(emit).not.toHaveBeenCalledWith("session:subscribe", {session_id:"visible-session",mode:"status"})
})


it("刷新当前会话状态保留完整订阅和 token 偏好", async () => {
  const timedEmits = vi.fn()
  const socket = new AgentSocket(fakeClient(async () => [], false, timedEmits))
  socket.subscribe("visible-session")
  timedEmits.mockClear()
  await socket.refreshRunningState("visible-session")
  expect(timedEmits).toHaveBeenCalledWith("session:subscribe", {
    session_id: "visible-session", event_format: "raw", internal_stream_tokens: true,
  }, expect.any(Function))
})


it.each([
  ["completed", false, false, "completed"],
  ["paused", false, false, "waiting_input"],
  ["failed", false, false, null],
  ["interrupted", false, false, null],
  ["cancelled", false, false, null],
  [undefined, false, false, null],
  ["unknown", false, false, null],
  ["completed", true, false, null],
  ["paused", true, false, null],
  ["completed", false, true, null],
  ["paused", false, true, null],
] as const)("主任务结束 %s queued=%s replayed=%s", (status, queued, replayed, expected) => {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  new AgentSocket(fakeClient(async () => [], false, undefined, handlers))
  vi.mocked(notifyTaskEvent).mockClear()
  handlers.get("chat:start")?.({ session_id: "main-task" })
  handlers.get("chat:end")?.({ session_id: "main-task", status, queued, replayed, chat_run_id: "run-1" })
  if (expected) {
    expect(notifyTaskEvent).toHaveBeenCalledExactlyOnceWith({
      sessionId: "main-task", kind: expected, dedupeKey: "chat:end:main-task:run-1",
    })
  } else {
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  }
})
