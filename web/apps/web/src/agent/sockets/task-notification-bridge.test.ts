import { type BladeClient, SessionHub } from "@blade-hq/agent-client/internal"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppEventRouter } from "./event-bridge"
import { notifyTaskEvent } from "./task-notification"

vi.mock("./task-notification", async () => ({
  ...(await vi.importActual("./task-notification")),
  notifyTaskEvent: vi.fn(),
}))

/** 真实 SessionHub + 假 socket：任务提醒由 Hub 级 runEnded 事件驱动，socket 事件只由 Hub 监听。 */
function fakeClient() {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const socket = {
    active: false,
    connected: true,
    id: "socket-1",
    io: { on: vi.fn() },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    }),
    off: vi.fn(),
    emit: vi.fn(),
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
    requestCommand: (_event: string, _payload: unknown) => Promise.resolve({ ok: true, is_running: false }),
    sessions: {
      getSessionTurnsPage: async () => ({ turns: [], nextBefore: null, currentMode: "executing" }),
      getSessionTurnCommands: async () => [],
      getSession: async () => ({}),
    },
  } as unknown as BladeClient
  ;(client as { hub: SessionHub }).hub = new SessionHub(client)
  const fire = (event: string, ...args: unknown[]) => {
    for (const handler of handlers.get(event) ?? []) handler(...args)
  }
  return { client, socket, fire }
}

let routers: AppEventRouter[] = []

function build(client: BladeClient) {
  const router = new AppEventRouter(client)
  routers.push(router)
  // Hub 在需要连接时才绑定 socket 监听（与生产一致：路由器构造时已 ensureConnected）
  client.hub.ensureConnected()
  return router
}

afterEach(() => {
  for (const router of routers) router.destroy()
  routers = []
})

describe("任务提醒链路", () => {
  it("子智能体、后台任务和系统状态都不触发任务提醒", () => {
    const { client, fire } = fakeClient()
    build(client)
    vi.mocked(notifyTaskEvent).mockClear()
    for (const notification of [
      { notification_type: "workspace_change", status: "done", title: "已切换工作目录" },
      { notification_type: "agent:start", status: "done", title: "子智能体开始" },
      { notification_type: "scenario:init_script_failed", status: "error", title: "初始化脚本执行失败，已跳过" },
      { notification_type: "agent:end", status: "done", title: "子智能体完成" },
      { notification_type: "bg:tasks_completed", status: "done", title: "后台任务完成" },
    ]) {
      fire("system:notification", { session_id: "s1", ...notification })
    }
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  })
})

it("回放终态更新会话状态但不弹出完成提醒", () => {
  const { client, fire } = fakeClient()
  build(client)
  vi.mocked(notifyTaskEvent).mockClear()
  fire("chat:end", { session_id: "replay-session", status: "completed", replayed: true })
  expect(notifyTaskEvent).not.toHaveBeenCalled()
})

it.each(["paused", "cancelled", "interrupted", "completed", "failed"])(
  "实时投影保留子任务 %s 但不发提醒",
  (runStatus) => {
    const { client, fire } = fakeClient()
    build(client)
    vi.mocked(notifyTaskEvent).mockClear()
    fire(
      "turn:events",
      {
        session_id: "child-session",
        events: [{ type: "agent:end", payload: { loop_name: "child", ok: true, run_status: runStatus } }],
      },
      () => undefined,
    )
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  },
)

it("完整订阅中的会话再登记状态订阅时不降级", async () => {
  const { client, socket } = fakeClient()
  build(client)
  const session = await client.hub.connect("visible-session")
  socket.emit.mockClear()
  const release = client.hub.watchStatus("visible-session")
  expect(socket.emit).not.toHaveBeenCalledWith("session:subscribe", {
    session_id: "visible-session",
    mode: "status",
  })
  release()
  session.dispose()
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
  const { client, fire } = fakeClient()
  build(client)
  vi.mocked(notifyTaskEvent).mockClear()
  fire("chat:start", { session_id: "main-task" })
  fire("chat:end", { session_id: "main-task", status, queued, replayed, chat_run_id: "run-1" })
  if (expected) {
    expect(notifyTaskEvent).toHaveBeenCalledExactlyOnceWith({
      sessionId: "main-task",
      kind: expected,
      dedupeKey: "chat:end:main-task:run-1",
    })
  } else {
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  }
})
