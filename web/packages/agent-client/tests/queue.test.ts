import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import type { TurnProjection } from "../src/schemas/projection"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"
import { SessionHub } from "../src/session/hub"
import {
  parseQueueAck,
  canDeliverQueuedMessage,
  shouldApplySnapshot,
  type QueuedMessage,
  type SessionQueueSnapshot,
} from "../src/session/queue"

type Handler = (...args: unknown[]) => void

function queueItem(id: string, overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id,
    content: `内容-${id}`,
    position: 0,
    version: 1,
    status: "pending",
    created_at: "2026-09-10T00:00:00Z",
    updated_at: "2026-09-10T00:00:00Z",
    ...overrides,
  }
}

function queueSnapshot(
  revision: number,
  items: QueuedMessage[] = [],
  overrides: Partial<SessionQueueSnapshot> = {},
): SessionQueueSnapshot {
  return {
    session_id: "s1",
    revision,
    paused: false,
    pause_reason: null,
    items,
    ...overrides,
  }
}

function okAck(snapshot: SessionQueueSnapshot): Record<string, unknown> {
  return { status: "ok", ...snapshot }
}

class QueueSocket {
  connected = false
  emitted: Array<{ event: string; data: unknown }> = []
  ackResponses: Record<string, Record<string, unknown>> = {
    "session:subscribe": { ok: true, is_running: false },
    "chat:queue:list": okAck(queueSnapshot(0)),
  }

  private handlers = new Map<string, Set<Handler>>()
  readonly io = { on: () => undefined }

  on(event: string, fn: Handler): void {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
    }
    set.add(fn)
  }

  emit(event: string, data?: unknown): void {
    this.emitted.push({ event, data })
  }

  timeout(_ms: number) {
    return {
      emit: (
        event: string,
        data: unknown,
        cb: (err: Error | null, response?: Record<string, unknown>) => void,
      ) => {
        this.emitted.push({ event, data })
        const response = this.ackResponses[event] ?? {}
        queueMicrotask(() => cb(null, response))
      },
    }
  }

  connect(): void {
    if (this.connected) return
    this.connected = true
    this.fire("connect")
  }

  disconnect(): void {
    this.connected = false
  }

  fire(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args)
  }

  emittedEvents(name: string) {
    return this.emitted.filter((entry) => entry.event === name)
  }
}

function makeClient(socket: QueueSocket, turns: TurnProjection[] = []): BladeClient {
  return {
    options: { baseUrl: "http://test.local" },
    requestCommand: BladeClient.prototype.requestCommand,
    socket: () => socket,
    sessions: {
      getSessionTurnIndex: vi.fn(async () => ({ sessionId: "s1", items: [] })),
      getSessionTurnsPage: vi.fn(async () => ({
        turns,
        nextBefore: null,
        currentMode: "executing" as const,
      })),
      getSessionTurnCommands: vi.fn(async () => []),
      getSession: vi.fn(async () => ({ replay_state: null })),
    },
  } as unknown as BladeClient
}

/** 直接驱动 AgentSession 的假 runtime；需要时用 overrides 换掉单条通道。 */
function makeRuntime(overrides: Partial<SessionRuntime> = {}): SessionRuntime {
  return {
    emitEvent: vi.fn(),
    emitWithAck: vi.fn(async () => ({})),
    ensureConnected: vi.fn(),
    fetchTurnIndex: vi.fn(async (sessionId: string) => ({ sessionId, items: [] })),
    fetchTurnsPage: vi.fn(async () => ({
      turns: [],
      nextBefore: null,
      currentMode: "executing" as const,
    })),
    fetchCommands: vi.fn(async () => []),
    fetchSessionInfo: vi.fn(async () => ({ replay_state: null })),
    updateReplay: vi.fn(async () => null),
    listDir: vi.fn(async () => []),
    countFiles: vi.fn(async () => 0),
    downloadFile: vi.fn(async () => undefined),
    attachAppCli: vi.fn(async (_sessionId, definition) => ({
      command: definition.command,
      runtime: definition.runtime,
      digest: "test",
    })),
    onDispose: vi.fn(() => true),
    ...overrides,
  }
}

describe("队列快照合并规则", () => {
  it("只接受同一会话、revision 严格更新的快照", () => {
    const current = queueSnapshot(3)
    expect(shouldApplySnapshot(current, queueSnapshot(4))).toBe(true)
    expect(shouldApplySnapshot(current, queueSnapshot(3))).toBe(false)
    expect(shouldApplySnapshot(current, queueSnapshot(2))).toBe(false)
    expect(shouldApplySnapshot(current, queueSnapshot(9, [], { session_id: "other" }))).toBe(false)
    expect(shouldApplySnapshot(undefined, queueSnapshot(0))).toBe(true)
  })

  it("conflict 解析出服务端快照，error / 结构不合法时快照为 null", () => {
    const conflict = parseQueueAck(
      { status: "conflict", message: "该消息已开始执行", ...queueSnapshot(7, [queueItem("a")]) },
      "s1",
    )
    expect(conflict).toMatchObject({ ok: false, conflict: true, message: "该消息已开始执行" })
    expect(conflict.snapshot?.revision).toBe(7)

    expect(parseQueueAck({ status: "error", message: "Access denied" }, "s1")).toEqual({
      ok: false,
      conflict: false,
      snapshot: null,
      message: "Access denied",
    })
    expect(parseQueueAck({ status: "ok", revision: "x" }, "s1")).toMatchObject({
      ok: false,
      conflict: false,
      snapshot: null,
      message: "队列操作失败",
    })
    expect(parseQueueAck(undefined, "s1")).toMatchObject({
      ok: false,
      snapshot: null,
      message: "队列操作失败",
    })
  })

  it("队列失败保留服务端给的 code，供调用方决定是否重试", () => {
    // 路由失败时服务端在 ack 里同时回 message（业务文案）与 code（机器原因）；
    // 只留 message 的话，调用方无法区分 owner_timeout / route_broken / owner_busy，
    // 也就无法实现文档里承诺的重试。
    expect(
      parseQueueAck(
        { status: "error", message: "本次操作超时，请重试。", code: "owner_timeout" },
        "s1",
      ),
    ).toEqual({
      ok: false,
      conflict: false,
      snapshot: null,
      message: "本次操作超时，请重试。",
      code: "owner_timeout",
    })

    expect(parseQueueAck({ status: "error", message: "Access denied" }, "s1")).toEqual({
      ok: false,
      conflict: false,
      snapshot: null,
      message: "Access denied",
    })

    expect(
      parseQueueAck(
        { status: "queued", message: null, ...queueSnapshot(3, [queueItem("a")]) },
        "s1",
      ),
    ).toMatchObject({ ok: true, snapshot: { revision: 3 } })
  })
})

describe("队列广播与本地快照", () => {
  it("旧 revision 的 chat:queue:updated 不覆盖新状态", async () => {
    const socket = new QueueSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("chat:queue:updated", {
      ...queueSnapshot(3, [queueItem("a")]),
      session_id: "s1",
    })
    expect(session.getState().queue.revision).toBe(3)

    socket.fire("chat:queue:updated", { ...queueSnapshot(2), session_id: "s1" })
    expect(session.getState().queue.revision).toBe(3)
    expect(session.getState().queue.items.map((item) => item.id)).toEqual(["a"])

    socket.fire("chat:queue:updated", { session_id: "s1", revision: 4, items: "nope" })
    expect(session.getState().queue.revision).toBe(3)
  })

  it("连接后自动拉一次权威快照，重连后补一次", async () => {
    const socket = new QueueSocket()
    socket.ackResponses["chat:queue:list"] = okAck(queueSnapshot(2, [queueItem("a")]))
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    expect(socket.emittedEvents("chat:queue:list")).toHaveLength(1)
    expect(session.getState().queue).toMatchObject({ session_id: "s1", revision: 2 })
    expect(session.getState().queue.items.map((item) => item.id)).toEqual(["a"])

    socket.disconnect()
    socket.fire("disconnect")
    socket.connect()
    await vi.waitFor(() =>
      expect(socket.emittedEvents("chat:queue:list")).toHaveLength(2),
    )
  })

  it("conflict ack 用服务端快照刷新本地，快照缺失时保持原值", async () => {
    const runtime = makeRuntime({
      emitWithAck: vi.fn(async (event: string) => {
        if (event === "chat:queue:list") {
          return okAck(queueSnapshot(1, [queueItem("a")]))
        }
        if (event === "chat:queue:update") {
          return {
            status: "conflict",
            message: "该消息已开始执行",
            ...queueSnapshot(2, [queueItem("a", { content: "服务端的新正文" })]),
          }
        }
        return { status: "error", message: "Access denied" }
      }),
    })
    const session = new AgentSession("s1", runtime, "connected")
    await session.refreshQueue()
    expect(session.getState().queue.revision).toBe(1)

    const conflict = await session.updateQueuedMessage("a", 1, "本地草稿")
    expect(conflict).toMatchObject({ ok: false, conflict: true, message: "该消息已开始执行" })
    expect(conflict.snapshot?.revision).toBe(2)
    expect(session.getState().queue).toMatchObject({ revision: 2 })
    expect(session.getState().queue.items[0]?.content).toBe("服务端的新正文")

    const before = session.getState().queue
    const failed = await session.cancelQueuedMessage("a", 2)
    expect(failed).toEqual({
      ok: false,
      conflict: false,
      snapshot: null,
      message: "Access denied",
    })
    expect(session.getState().queue).toBe(before)
  })
})

describe("队列命令", () => {
  it("queueMessage 结果未知时用同一个 client_request_id 重试", async () => {
    const sent: Array<Record<string, unknown>> = []
    let attempt = 0
    const runtime = makeRuntime({
      emitWithAck: vi.fn(async (event: string, data: unknown) => {
        expect(event).toBe("chat:append")
        sent.push(data as Record<string, unknown>)
        attempt += 1
        if (attempt === 1) throw new Error("operation has timed out")
        return okAck(queueSnapshot(1, [queueItem("a", { content: "排队一条" })]))
      }),
    })
    const session = new AgentSession("s1", runtime, "connected")

    const result = await session.queueMessage("排队一条")

    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[0]?.client_request_id).toBeTruthy()
    expect(sent[1]?.client_request_id).toBe(sent[0]?.client_request_id)
    expect(sent[0]).toMatchObject({ session_id: "s1", message: "排队一条" })
    expect(session.getState().queue.revision).toBe(1)
  })

  it("queueMessage 重试有界：一直失败也不会制造第二条", async () => {
    const emitWithAck = vi.fn(async () => {
      throw new Error("operation has timed out")
    })
    const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")

    const result = await session.queueMessage("排队一条")

    expect(result).toMatchObject({ ok: false, conflict: false, snapshot: null })
    expect(emitWithAck).toHaveBeenCalledTimes(2)
  })

  it("重排撞上版本冲突：用冲突响应里的最新快照重排一次，不甩「刷新后重试」", async () => {
    const sent: Array<Record<string, unknown>> = []
    let attempt = 0
    const runtime = makeRuntime({
      emitWithAck: vi.fn(async (event: string, data: unknown) => {
        expect(event).toBe("chat:queue:reorder")
        sent.push(data as Record<string, unknown>)
        attempt += 1
        if (attempt === 1) {
          return {
            status: "conflict",
            message: "队列内容已变化，请刷新后重试",
            ...queueSnapshot(7, [queueItem("a"), queueItem("b"), queueItem("c")]),
          }
        }
        return okAck(queueSnapshot(8, [queueItem("c"), queueItem("a"), queueItem("b")]))
      }),
    })
    const session = new AgentSession("s1", runtime, "connected")

    const result = await session.reorderQueuedMessages(6, ["c", "a", "b"])

    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ session_id: "s1", expected_revision: 6, ordered_ids: ["c", "a", "b"] })
    expect(sent[1]).toMatchObject({ expected_revision: 7, ordered_ids: ["c", "a", "b"] })
    expect(session.getState().queue.revision).toBe(8)
  })

  it("重排时已被领走的条目自动剔除，剩下的保持用户拖出来的次序", async () => {
    const sent: Array<Record<string, unknown>> = []
    let attempt = 0
    const runtime = makeRuntime({
      emitWithAck: vi.fn(async (_event: string, data: unknown) => {
        sent.push(data as Record<string, unknown>)
        attempt += 1
        if (attempt === 1) {
          return {
            status: "conflict",
            message: "队列内容已变化，请刷新后重试",
            ...queueSnapshot(9, [queueItem("a"), queueItem("c")]),
          }
        }
        return okAck(queueSnapshot(10, [queueItem("c"), queueItem("a")]))
      }),
    })
    const session = new AgentSession("s1", runtime, "connected")

    const result = await session.reorderQueuedMessages(8, ["c", "b", "a"])

    expect(result.ok).toBe(true)
    expect(sent[1]).toMatchObject({ expected_revision: 9, ordered_ids: ["c", "a"] })
  })

  it("队列已被清空时拖动不算失败：返回最新快照让界面同步", async () => {
    const emitWithAck = vi.fn(async () => ({
      status: "conflict",
      message: "队列内容已变化，请刷新后重试",
      ...queueSnapshot(11, []),
    }))
    const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")

    const result = await session.reorderQueuedMessages(10, ["a"])

    expect(result).toMatchObject({ ok: true, conflict: false, message: null })
    expect(emitWithAck).toHaveBeenCalledTimes(1)
  })

  it("入队不伪造本地乐观用户消息：等待消息只从队列快照投影", async () => {
    const socket = new QueueSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const messagesBefore = session.getState().messages

    await session.queueMessage("补充一条")

    expect(session.getState().messages).toBe(messagesBefore)
    expect(session.getState().turns).toHaveLength(0)
    const appended = socket.emittedEvents("chat:append")
    expect(appended).toHaveLength(1)
    expect(appended[0]?.data).toMatchObject({ session_id: "s1", message: "补充一条" })

    socket.fire("chat:queue:updated", {
      ...queueSnapshot(1, [queueItem("a", { content: "补充一条" })]),
      session_id: "s1",
    })
    expect(session.getState().queue.items.map((item) => item.content)).toEqual(["补充一条"])
    expect(session.getState().messages.some((message) => message.role === "user")).toBe(false)
  })
})

it("prepared send persists its ID across a lost acknowledgement and exposes authoritative receipt", async () => {
  const calls: Array<{ event: string; data: unknown }> = []
  let lost = true
  const runtime = makeRuntime({ emitWithAck: vi.fn(async (event, data) => {
    calls.push({ event, data })
    if (event === "chat:append") {
      if (lost) { lost = false; throw new Error("ack lost") }
      return { ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "item-1", queue_status: "consumed", execution_id: "run-1" } }
    }
    return { status: "accepted", item_id: "item-1", queue_status: "consumed", execution_id: "run-1" }
  }) })
  const session = new AgentSession("s1", runtime, "connected")
  const options = { mode: "executing" as const, model: "chosen", headless: true, queueWhenRunning: false, contextAttachments: [{ id: "receipt-1", label: "报告", content: "完整结果", data: { status: "succeeded" } }] }
  const request = session.prepareSend("hello", options)
  options.model = "changed"
  options.contextAttachments[0].content = "后续变化"
  expect(calls).toHaveLength(0)
  const saved = JSON.parse(JSON.stringify(request))
  expect((await session.sendPrepared(saved)).status).toBe("unknown")
  expect(await session.sendPrepared(saved)).toMatchObject({ status: "accepted", requestId: request.requestId, executionId: "run-1" })
  const sends = calls.filter(c => c.event === "chat:append")
  expect(sends[0].data).toEqual(sends[1].data)
  expect(sends[0].data).toMatchObject({ message: "hello", prepared_options: { model: "chosen", headless: true, queue_when_running: false, context_attachments: [{ content: "完整结果" }] }, client_request_id: request.requestId })
})

it("historical and streaming messages preserve the same structured request ID", async () => {
  const { projectHistory, ClientProjectionBuilder } = await import("../src/shared/projection")
  const { withTurns, createInitialSessionState } = await import("../src/session/state")
  const attachments = [{ id: "receipt", label: "报告", content: "原始摘要", data: { taskId: "internal" } }]
  const history = projectHistory([{ id: "user-1", kind: "message", loop_name: "root", client_request_id: "request-1", message: { role: "user", content: "hello", context_attachments: attachments } }])
  const updates = new ClientProjectionBuilder().processBatch([{ type: "user:message", payload: { entry_id: "user-1", content: "hello", context_attachments: attachments, client_request_id: "request-1", loop_name: "root" } }])
  const live = updates.filter(u => u.kind === "upsert").map(u => u.turn)
  for (const turns of [history, live]) {
    expect(withTurns(createInitialSessionState("s1"), turns).messages[0]).toMatchObject({ content: "hello", client_request_id: "request-1", context_attachments: attachments })
  }
})


it("keeps the BA submitted result independently of the message window for live and reconnect delivery", () => {
  const result = { result: "verified artifact", description: "done", err_msg: "" }
  const payload = { status: "completed", chat_run_id: "run-long", result }
  const live = new AgentSession("s1", makeRuntime(), "connected")
  const restored = new AgentSession("s1", makeRuntime(), "connected")
  live._handleChatEnd(payload)
  const end = { type: "log:record", log_seq: 100, payload: { kind: "run_end", events: [{ type: "chat:end", payload }] } }
  restored._handleTurnEvents([end], true)
  expect(restored.getState().messages).toEqual([])
  expect(restored.getState().lastRun).toEqual(live.getState().lastRun)
  expect(restored.getState().lastRun).toEqual({ runId: "run-long", status: "completed", result })
  restored._handleTurnEvents([end], true)
  expect(restored.getState().lastRun?.result).toEqual(result)
  restored._handleChatEnd({ status: "interrupted", queued: true, chat_run_id: "cancelled-input" })
  expect(restored.getState().lastRun?.runId).toBe("run-long")
  restored._handleTurnEvents([{ type: "log:retract", payload: {} }])
  expect(restored.getState().lastRun).toBeNull()
  live.dispose(); restored.dispose()
})

it("freezes explicit Context revocations and preserves them in stream and history", async () => {
  const { snapshotContextAttachments } = await import("../src/schemas/context-attachments")
  const { projectHistory, ClientProjectionBuilder } = await import("../src/shared/projection")
  const revoked = { id: "board", label: "Board", content: "", action: "remove" as "remove" | "restore" }
  const request = new AgentSession("s1", makeRuntime(), "connected").prepareSend("continue", { contextAttachments: [revoked] })
  revoked.action = "restore"
  expect(request.options.contextAttachments).toEqual([{ ...revoked, action: "remove" as "remove" | "restore" }])
  expect(() => snapshotContextAttachments([{ ...revoked, action: "remove" as "remove" | "restore", content: "stale value" }])).toThrow()
  const attachments = request.options.contextAttachments
  const historical = projectHistory([{ id: "input", kind: "message", message: { role: "user", content: "continue", context_attachments: attachments } }])
  const live = new ClientProjectionBuilder().processBatch([{ type: "user:message", payload: { entry_id: "input", content: "continue", context_attachments: attachments } }])
  expect(historical[0].context_attachments).toEqual(attachments)
  expect(live.filter(update => update.kind === "upsert")[0].turn.context_attachments).toEqual(attachments)
})

it("preserves next-turn-only input capability and blocks immediate delivery", () => {
  const parsed = parseQueueAck(okAck(queueSnapshot(1, [{ ...queueItem("pack-event"), next_turn_only: true }])), "s1")
  const item = parsed.snapshot!.items[0]!
  expect(canDeliverQueuedMessage(item)).toBe(false)
  expect(canDeliverQueuedMessage(queueItem("ordinary"))).toBe(true)
})
