import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import type { TurnProjection } from "../src/schemas/projection"
import { AgentSessionError } from "../src/session/errors"
import { AgentSession, type SendOptions, type SessionRuntime } from "../src/session/agent-session"
import { SessionHub } from "../src/session/hub"
import {
  parseQueueAck,
  canDeliverQueuedMessage,
  shouldApplySnapshot,
  type QueuedMessage,
  type SessionQueueSnapshot,
} from "../src/session/queue"

// Applications persist their business input and request ID, without an SDK prepare API.
function savedInput(content: string, options: SendOptions = {}) {
  return JSON.parse(JSON.stringify({ content, options, requestId: crypto.randomUUID() })) as { content: string; options: SendOptions; requestId: string }
}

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
    "chat:append": { ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "item-1", queue_status: "pending" } },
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
  const { emitWithAck = vi.fn(async () => ({})), ...rest } = overrides
  return {
    emitEvent: vi.fn(),
    emitWithAck: (event, data, timeout) => event === "session:subscribe"
      ? Promise.resolve({ ok: true })
      : emitWithAck(event, data, timeout),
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
    ...rest,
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
  it("排队与普通输入使用相同的可靠发送入口，取消只结束本地等待", async () => {
    vi.useFakeTimers()
    try {
      const emitWithAck = vi.fn(async (_event: string, _data: unknown) => { throw new Error("ACK lost") })
      const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
      const controller = new AbortController()
      const pending = session.send("排队一条", { requestId: "saved-request", queueWhenRunning: true, signal: controller.signal })
      const stopped = expect(pending).rejects.toThrow("stop local wait")
      await vi.advanceTimersByTimeAsync(1000)
      controller.abort(new Error("stop local wait"))
      await stopped
      expect(emitWithAck).toHaveBeenCalledTimes(2)
      for (const call of emitWithAck.mock.calls) expect(call[1]).toMatchObject({ client_request_id: "saved-request", options: { queue_when_running: true } })
      expect(session.isDisposed).toBe(false)
      expect(session.getState().messages).toEqual([])
      await vi.runAllTimersAsync()
      expect(emitWithAck).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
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
    socket.ackResponses["chat:append"] = { ...okAck(queueSnapshot(1, [queueItem("a", { content: "补充一条" })])), delivery: { status: "accepted", item_id: "a", queue_status: "pending" } }
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const messagesBefore = session.getState().messages

    await session.send("补充一条", { queueWhenRunning: true })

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

it("send retries lost ACKs inside SDK with the same frozen intent", async () => {
  vi.useFakeTimers()
  try {
    const calls: Array<{ event: string; data: unknown }> = []
    let losses = 3
    const runtime = makeRuntime({ emitWithAck: vi.fn(async (event, data) => {
      calls.push({ event, data })
      if (losses-- > 0) throw new Error("ack lost")
      return { ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "item-1", queue_status: "consumed", execution_id: "run-1" } }
    }) })
    const session = new AgentSession("s1", runtime, "connected")
    const options = { mode: "executing" as const, model: "chosen", headless: true, queueWhenRunning: false, contextAttachments: [{ id: "receipt-1", label: "报告", content: "完整结果", data: { status: "succeeded" } }] }
    const request = savedInput("hello", options)
    options.model = "changed"
    options.contextAttachments[0].content = "后续变化"
    expect(calls).toHaveLength(0)
    const saved = JSON.parse(JSON.stringify(request))
    const pending = session.send(saved.content, { ...saved.options, requestId: saved.requestId })
    saved.options.model = "mutated while waiting"
    await vi.runAllTimersAsync()
    expect(await pending).toMatchObject({ status: "accepted", requestId: request.requestId, executionId: "run-1" })
    expect(calls).toHaveLength(4)
    for (const call of calls) expect(call).toEqual(calls[0])
    expect(calls[0].data).toMatchObject({ message: "hello", options: { model: "chosen", headless: true, queue_when_running: false, context_attachments: [{ content: "完整结果" }] }, client_request_id: request.requestId })
  } finally { vi.useRealTimers() }
})

it.each(["rejected", "conflict"])("send stops at an explicit BA %s", async status => {
  const emitWithAck = vi.fn(async () => ({ status, message: "Invalid intent", ...(status === "rejected" ? { code: "no_pending_question" } : {}) }))
  const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
  session._handleChatStart()
  const onExecutionError = vi.fn()
  session.on("error", onExecutionError)
  const originalStatus = session.getState().status
  const request = savedInput("hello")
  expect(await session.send(request.content, { ...request.options, requestId: request.requestId })).toEqual({ status: "rejected", requestId: request.requestId, message: "Invalid intent", ...(status === "rejected" ? { code: "no_pending_question" } : {}) })
  expect(session.getState().errorMessage).toBe("Invalid intent")
  expect(session.getState().status).toBe(originalStatus)
  expect(originalStatus).toBe("running")
  expect(onExecutionError).not.toHaveBeenCalled()
  expect(emitWithAck).toHaveBeenCalledTimes(1)
})

it.each(["no_pending_question", "old_child_question"])("closes only the rejected question and preserves the %s receipt", async code => {
  const emitWithAck = vi.fn(async () => ({ status: "rejected", code, message: "该确认已结束" }))
  const fetchSessionInfo = vi.fn(async () => ({ status: "completed" as const }))
  const session = new AgentSession("s1", makeRuntime({ emitWithAck, fetchSessionInfo }), "connected")
  session._handleTurnEnd({
    id: "assistant", turn_id: "assistant", sequence: 1, loop_id: "root", role: "assistant",
    status: "completed", blocks: [], model: null, usage: null, duration_ms: null,
    tool_calls: ["stale", "other"].map(id => ({
      id, tool_name: "AskUserQuestion", arguments: "{}", display_name: "提问", status: "awaiting_answer",
    })),
  })
  const requestId = crypto.randomUUID()
  expect(await session.send("答案", { requestId, waitForSubscription: false, askUserAnswer: { tool_call_id: "stale" } })).toEqual({
    status: "rejected", requestId, code, message: "该确认已结束",
  })
  expect(session.getState().turns[0]?.tool_calls.map(call => call.status)).toEqual(["done", "awaiting_answer"])
  expect(fetchSessionInfo).toHaveBeenCalledExactlyOnceWith("s1", { fresh: true })
  expect(session.getState().status).toBe("completed")
  expect(emitWithAck).toHaveBeenCalledTimes(1)
})

it("send retries temporary error ACKs and malformed responses", async () => {
  vi.useFakeTimers()
  try {
    const emitWithAck = vi.fn()
      .mockResolvedValueOnce({ status: "error", code: "service_unavailable" })
      .mockRejectedValueOnce(new AgentSessionError("owner unavailable", "owner_timeout"))
      .mockResolvedValueOnce({ status: "ok" })
      .mockResolvedValueOnce({ ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "item-1" } })
    const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
    const pending = session.send("hello")
    await vi.runAllTimersAsync()
    expect(await pending).toMatchObject({ status: "accepted", itemId: "item-1" })
    expect(emitWithAck).toHaveBeenCalledTimes(4)
  } finally { vi.useRealTimers() }
})

it.each(["access_denied", "license_denied"])("%s after a lost ACK stops local retries without rejecting the original input", async code => {
  vi.useFakeTimers()
  try {
    const emitWithAck = vi.fn()
      .mockRejectedValueOnce(new Error("ACK lost after commit"))
      .mockResolvedValueOnce({ status: "error", code, message: "Submission blocked" })
    const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
    const request = savedInput("hello")
    const saved = JSON.stringify(request)
    const pending = session.send(request.content, { ...request.options, requestId: request.requestId })
    const blocked = expect(pending).rejects.toMatchObject({ code })
    await vi.runAllTimersAsync()
    await blocked
    expect(emitWithAck).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(request)).toBe(saved)
    const accepted = vi.fn(async () => ({ ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "committed-before-ack-loss" } }))
    const restored = new AgentSession("s1", makeRuntime({ emitWithAck: accepted }), "connected")
    expect(await restored.send(JSON.parse(saved).content, { ...JSON.parse(saved).options, requestId: JSON.parse(saved).requestId })).toMatchObject({ status: "accepted", itemId: "committed-before-ack-loss" })
    expect(accepted.mock.calls[0]).toEqual(emitWithAck.mock.calls[0])
  } finally { vi.useRealTimers() }
})

it("disposing stops local waiting without rejecting or changing the persisted request", async () => {
  vi.useFakeTimers()
  try {
    const emitWithAck = vi.fn(async () => { throw new Error("ack lost") })
    const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
    const saved = JSON.stringify(savedInput("hello"))
    const pending = session.send(JSON.parse(saved).content, { ...JSON.parse(saved).options, requestId: JSON.parse(saved).requestId })
    const stopped = expect(pending).rejects.toMatchObject({ code: "session_disposed" })
    await vi.advanceTimersByTimeAsync(0)
    session.dispose()
    await stopped
    await vi.runAllTimersAsync()
    expect(emitWithAck).toHaveBeenCalledTimes(1)
    const restoredEmit = vi.fn(async () => ({ ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "original-item" } }))
    const restored = new AgentSession("s1", makeRuntime({ emitWithAck: restoredEmit }), "connected")
    expect(await restored.send(JSON.parse(saved).content, { ...JSON.parse(saved).options, requestId: JSON.parse(saved).requestId })).toMatchObject({ status: "accepted", itemId: "original-item" })
    expect(restoredEmit.mock.calls[0]).toEqual(emitWithAck.mock.calls[0])
    await expect(session.send(JSON.parse(saved).content, { ...JSON.parse(saved).options, requestId: JSON.parse(saved).requestId })).rejects.toMatchObject({ code: "session_disposed" })
  } finally { vi.useRealTimers() }
})

it("historical and streaming messages preserve the same structured request ID", async () => {
  const attachments = [{ id: "receipt", label: "报告", content: "原始摘要", data: { taskId: "internal" } }]
  const turn: TurnProjection = {
    id: "user-1", turn_id: "user-1", sequence: 1, loop_id: "root", role: "user",
    status: "completed", blocks: [{ type: "text", content: "hello" }], tool_calls: [],
    model: null, usage: null, duration_ms: null,
    client_request_id: "request-1", context_attachments: attachments,
  }
  const historical = AgentSession.fromTurns("s1", [turn])
  const live = AgentSession.fromTurns("s1", [])
  live._handleTurnEvents([{ type: "turn:snapshot", payload: { turn } }])
  for (const session of [historical, live]) {
    expect(session.getState().messages[0]).toMatchObject({ content: "hello", client_request_id: "request-1", context_attachments: attachments })
    session.dispose()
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

it("freezes explicit Context revocations on the submitted request", async () => {
  const { snapshotContextAttachments } = await import("../src/schemas/context-attachments")
  const revoked = { id: "board", label: "Board", content: "", action: "remove" as "remove" | "restore" }
  const request = savedInput("continue", { contextAttachments: [revoked] })
  revoked.action = "restore"
  expect(request.options.contextAttachments).toEqual([{ ...revoked, action: "remove" as "remove" | "restore" }])
  expect(() => snapshotContextAttachments([{ ...revoked, action: "remove" as "remove" | "restore", content: "stale value" }])).toThrow()

})

it("preserves next-turn-only input capability and blocks immediate delivery", () => {
  const parsed = parseQueueAck(okAck(queueSnapshot(1, [{ ...queueItem("pack-event"), next_turn_only: true }])), "s1")
  const item = parsed.snapshot!.items[0]!
  expect(canDeliverQueuedMessage(item)).toBe(false)
  expect(canDeliverQueuedMessage(queueItem("ordinary"))).toBe(true)
})


describe("single send replay decisions", () => {
  it("keeps the same full input and request until a pre-admission choice is accepted", async () => {
    const calls: Array<Record<string, unknown>> = []
    const runtime = {
      ensureConnected() {},
      onDispose() { return () => {} },
      async emitWithAck(event: string, payload: Record<string, unknown>) {
        if (event === "session:subscribe") return { ok: true }
        expect(event).toBe("chat:append")
        calls.push(JSON.parse(JSON.stringify(payload)))
        if (calls.length === 1) return { status: "decision_required", replay_mismatch: { actual_message: "new", expected_message: "old" } }
        return { status: "ok", delivery: { status: "accepted", item_id: "one" } }
      },
    } as unknown as SessionRuntime
    const session = new AgentSession("s1", runtime, "connected")
    const first = vi.fn(({ respond }) => respond("keep_replay"))
    const other = vi.fn()
    session.on("replayMismatch", first)
    session.on("replayMismatch", other)
    const message = [{ type: "text" as const, text: "new" }, { type: "image_url" as const, image_url: { url: "data:image/png;base64,a" } }]
    const refs = [{ topic_id: "topic", path: "a.txt" }]
    expect(await session.send(message, { requestId: "replay-one", topicAssetRefs: refs, queueWhenRunning: true })).toMatchObject({ status: "accepted", requestId: "replay-one" })
    expect(first).toHaveBeenCalledOnce()
    expect(other).not.toHaveBeenCalled()
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({ ...calls[0], replay_resolution: "keep_replay" })
    expect(calls[1]).toMatchObject({ client_request_id: "replay-one", message, options: { topic_asset_refs: refs } })
    session.dispose()
  })

  it("releases an unanswered decision locally without submitting a second input", async () => {
    const submit = vi.fn(async () => ({ status: "decision_required", replay_mismatch: { actual_message: "new", expected_message: "old" } }))
    const session = new AgentSession("s1", makeRuntime({ emitWithAck: submit }), "connected")
    const controller = new AbortController()
    session.on("replayMismatch", () => controller.abort(new Error("local timeout")))
    await expect(session.send("new", { requestId: "waiting", signal: controller.signal, queueWhenRunning: true })).rejects.toThrow("local timeout")
    expect(submit).toHaveBeenCalledOnce()
    session.dispose()
  })
})

it("preserves the input and reports a retryable model catalogue error", async () => {
  const emitWithAck = vi.fn().mockResolvedValueOnce({ status: "error", code: "model_catalog_unavailable", message: "暂时无法核验所选模型，原消息已保留，请重试" })
    .mockResolvedValueOnce({ ...okAck(queueSnapshot(1)), delivery: { status: "accepted", item_id: "model-ready" } })
  const session = new AgentSession("s1", makeRuntime({ emitWithAck }), "connected")
  const request = { requestId: "same-model-request", model: "provider-a::flash" }
  await expect(session.send("original", request)).rejects.toMatchObject({ code: "model_catalog_unavailable", message: "暂时无法核验所选模型，原消息已保留，请重试" })
  expect(emitWithAck).toHaveBeenCalledTimes(1)
  expect(await session.send("original", request)).toMatchObject({ status: "accepted", itemId: "model-ready" })
  expect(emitWithAck.mock.calls[1]).toEqual(emitWithAck.mock.calls[0])
})
