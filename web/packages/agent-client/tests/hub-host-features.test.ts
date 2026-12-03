import { getServerTime } from "../src/server-clock"
import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import type { TurnProjection } from "../src/schemas/projection"
import type { RawEvent } from "../src/shared/projection"
import type { SessionDetailSnapshot } from "../src/session/agent-session"
import { SessionHub } from "../src/session/hub"
import { createInitialSessionState, upsertTurn, withTurns } from "../src/session/state"
import { makeToolCall, makeTurn, textBlock } from "./factories"

type AnyHandler = (...args: unknown[]) => void

class FakeSocket {
  connected = false
  active = false
  emitted: Array<{ event: string; data: unknown }> = []
  ackResponses: Record<string, Record<string, unknown>> = {
    "session:subscribe": { ok: true, is_running: false },
    "chat:append": { status: "ok", delivery: { status: "accepted", item_id: "one", queue_status: "pending" } },
    "chat:stop": { status: "idle" },
  }
  private handlers = new Map<string, Set<AnyHandler>>()
  readonly io = { on: (_event: string, _fn: AnyHandler) => undefined }

  on(event: string, fn: AnyHandler): void {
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
      emit: (event: string, data: unknown, cb: (err: Error | null, response?: Record<string, unknown>) => void) => {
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

  subscribes(sessionId: string) {
    return this.emitted.filter(
      (entry) =>
        entry.event === "session:subscribe" &&
        (entry.data as { session_id?: string }).session_id === sessionId,
    )
  }
}

function makeClient(
  socket: FakeSocket,
  options: { turns?: TurnProjection[]; detail?: SessionDetailSnapshot } = {},
) {
  const getSessionTurnsPage = vi.fn(async () => ({
    turns: options.turns ?? [],
    nextBefore: null,
    currentMode: "executing" as const,
  }))
  const getSessionTurnCommands = vi.fn(async () => [])
  const getSession = vi.fn(async () => options.detail ?? {})
  const client = {
    options: { baseUrl: "http://test.local" },
    requestCommand: BladeClient.prototype.requestCommand,
    socket: () => socket,
    sessions: { getSessionTurnsPage, getSessionTurnCommands, getSession },
  } as unknown as BladeClient
  return { client, getSessionTurnsPage, getSessionTurnCommands, getSession }
}

async function settle() {
  for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe("原生运行时", () => {
  it("回放批次用本次服务器时间校准，首 token 使用服务器起点", async () => {
    const socket = new FakeSocket()
    const { client } = makeClient(socket)
    const session = await new SessionHub(client).connect("clock-session")
    const startedAt = "2026-10-14T10:00:00Z"
    socket.fire("turn:events", {
      session_id: "clock-session", server_time: "2026-10-14T10:00:10Z", replayed: true,
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "clock-turn" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "正在处理", started_at: startedAt } },
      ],
    })
    expect(getServerTime(client)).toBeGreaterThanOrEqual(Date.parse("2026-10-14T10:00:10Z"))
    expect(getServerTime(client)).toBeLessThan(Date.parse("2026-10-14T10:00:11Z"))
    expect(session.getState().messages[0]?.timestamp).toBe(startedAt)
  })



  it("保留空的流式回合（由列表自己的占位规则处理）", async () => {
    const socket = new FakeSocket()
    const { client } = makeClient(socket, {})
    const session = await new SessionHub(client).connect("sandbox-1")
    socket.fire("turn:events", {
      session_id: "sandbox-1",
      events: [{ type: "loop:turn", payload: { loop_name: "root", turn: 1, turn_id: "t-sandbox" } }],
    }, () => undefined)
    expect(session.getState().turns.map((turn) => turn.turn_id)).toContain("t-sandbox")
  })


})

describe("排队中断的 chat:end", () => {
  it.each(["same-request", "other-request"])("legacy queued end for %s cannot terminate the current execution", async (requestId) => {
    const socket = new FakeSocket()
    const { client } = makeClient(socket)
    const session = await new SessionHub(client).connect("queued-1")
    socket.fire("chat:start", { session_id: "queued-1" })
    expect(await session.send("new input", { requestId: "same-request" })).toMatchObject({ status: "accepted" })
    socket.fire("chat:end", { session_id: "queued-1", status: "interrupted", queued: true, cancelled_client_request_ids: [requestId] })
    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().status).toBe("running")
    expect(session.getState().turns.some(turn => turn.turn_id.startsWith("local-user-"))).toBe(false)
  })

  it("过期的排队回滚不作为运行结束广播给 Hub 级监听方", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const session = await hub.connect("queued-3")
    const ended = vi.fn()
    hub.on("runEnded", ended)
    await session.send("新的一条")

    socket.fire("chat:end", {
      session_id: "queued-3",
      status: "interrupted",
      queued: true,
      cancelled_client_request_ids: ["older-request"],
    })
    expect(ended).not.toHaveBeenCalled()

    socket.fire("chat:end", { session_id: "queued-3", status: "completed" })
    expect(ended).toHaveBeenCalledOnce()
  })
})

describe("经验引用保留", () => {
  it("完成投影和历史同步缺少字段时保留已收到的经验引用", () => {
    const memoryRefs = [{ id: 7, content_preview: "保留这条经验", skill_name: "报告分析" }]
    const streaming = makeTurn({
      turn_id: "memory-turn",
      status: "streaming",
      blocks: [textBlock("回答")],
      memory_refs: memoryRefs,
    })
    const completed = { ...streaming, status: "completed" as const, memory_refs: null }
    let state = withTurns(createInitialSessionState("memory"), [streaming])
    state = upsertTurn(state, completed)
    expect(state.turns[0].memory_refs).toEqual(memoryRefs)
    state = withTurns(state, [completed])
    expect(state.turns[0].memory_refs).toEqual(memoryRefs)
  })
})

describe("token 订阅偏好", () => {
  const tokensOf = (socket: FakeSocket, sessionId: string) =>
    socket.subscribes(sessionId).map((entry) => (entry.data as { internal_stream_tokens?: boolean }).internal_stream_tokens)

  it("没设置时订阅不带字段；设置后空闲会话立即按新偏好重订阅", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    await hub.connect("token-subscription-1")
    expect(tokensOf(socket, "token-subscription-1")).toEqual([undefined])

    hub.setStreamTokens(false)
    await settle()
    expect(tokensOf(socket, "token-subscription-1")).toEqual([undefined, false])

    await hub.connect("token-subscription-2")
    expect(tokensOf(socket, "token-subscription-2")).toEqual([false])
  })

  it("运行中不切换，这一轮结束后再重订阅", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    hub.setStreamTokens(true)
    const session = await hub.connect("token-subscription-3")
    socket.fire("chat:start", { session_id: "token-subscription-3" })
    expect(session.getState().isStreaming).toBe(true)

    hub.setStreamTokens(false)
    await settle()
    expect(tokensOf(socket, "token-subscription-3")).toEqual([true])

    await hub.connect("token-subscription-4")
    expect(tokensOf(socket, "token-subscription-4")).toEqual([false])

    socket.fire("chat:end", { session_id: "token-subscription-3", status: "completed" })
    await settle()
    expect(tokensOf(socket, "token-subscription-3")).toEqual([true, false])
  })
})

describe("状态订阅与 Hub 级事件", () => {
  it("没有会话实例的状态订阅也能收到运行结束，重连后批量补回订阅", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const ended = vi.fn()
    hub.on("runEnded", ended)
    const release = hub.watchStatus("bg-1")
    hub.watchStatus("bg-2")

    expect(socket.emitted).toContainEqual({
      event: "session:subscribe",
      data: { session_id: "bg-1", mode: "status", event_format: "log" },
    })
    socket.fire("chat:end", { session_id: "bg-1", status: "completed", chat_run_id: "run-1" })
    expect(ended).toHaveBeenCalledWith({
      sessionId: "bg-1",
      status: "completed",
      queued: false,
      replayed: false,
      chatRunId: "run-1",
    })

    release()
    expect(socket.emitted.at(-1)).toEqual({ event: "session:unsubscribe", data: { session_id: "bg-1" } })

    socket.disconnect()
    socket.fire("disconnect")
    socket.emitted = []
    socket.connect()
    expect(socket.emitted).toContainEqual({ event: "session:subscribe", data: { session_id: "bg-2", mode: "status", event_format: "log" } })
  })

  it("分别报告单项和部分批量订阅失败，保持运行事件独立", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const failed = vi.fn()
    const ended = vi.fn()
    const runError = vi.fn()
    hub.on("statusSubscriptionError", failed)
    hub.on("runEnded", ended)
    hub.on("runError", runError)
    socket.ackResponses["session:subscribe"] = {}
    hub.watchStatus("denied")
    await settle()
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "denied", code: "subscription_failed" }))
    socket.ackResponses["session:subscribe"] = { ok: true }
    hub.watchStatus("running")
    hub.watchStatus("omitted")
    await settle()
    failed.mockClear()
    socket.ackResponses["session:subscribe_batch"] = { ok: true, results: [
      { ok: true, session_id: "running", is_running: true },
      { ok: false, session_id: "denied", code: "access_denied", message: "denied" },
    ] }
    socket.fire("connect")
    await settle()
    expect(failed.mock.calls.map(([event]) => [event.sessionId, event.code])).toEqual([
      ["denied", "access_denied"], ["omitted", "subscription_failed"],
    ])
    expect(ended).not.toHaveBeenCalled()
    expect(runError).not.toHaveBeenCalled()
    socket.fire("chat:end", { session_id: "running", status: "completed" })
    expect(ended).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "running" }))
  })

  it("完整订阅的会话释放后，若仍有状态订阅则补回状态房间", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const session = await hub.connect("both-1")
    hub.watchStatus("both-1")
    expect(socket.subscribes("both-1").some((entry) => (entry.data as { mode?: string }).mode === "status")).toBe(false)

    session.dispose()
    const tail = socket.emitted.slice(-2)
    expect(tail).toEqual([
      { event: "session:unsubscribe", data: { session_id: "both-1" } },
      { event: "session:subscribe", data: { session_id: "both-1", mode: "status", event_format: "log" } },
    ])
  })

  it("离开会话后再次进入会重新加入完整事件房间", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const first = await hub.connect("again-1")
    hub.watchStatus("again-1")
    first.dispose()
    expect(socket.emitted.at(-1)).toEqual({ event: "session:subscribe", data: { session_id: "again-1", mode: "status", event_format: "log" } })

    await hub.connect("again-1")
    const full = socket.subscribes("again-1").filter((entry) => (entry.data as { mode?: string }).mode === undefined)
    expect(full).toHaveLength(2)
    expect(full.every((entry) => (entry.data as { event_format?: string }).event_format === "log")).toBe(true)
  })

  it("session:updated 与运行开始 / 出错都以 Hub 级事件送出，并照常路由给会话实例", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const session = await hub.connect("meta-1")
    const events: string[] = []
    hub.on("runStarted", (event) => events.push(`start:${event.sessionId}`))
    hub.on("runError", (event) => events.push(`error:${event.sessionId}:${event.message}`))
    hub.on("sessionUpdated", (event) => events.push(`updated:${event.sessionId}:${String(event.data.intent)}`))

    socket.fire("chat:start", { session_id: "meta-1" })
    socket.fire("session:updated", { session_id: "meta-1", intent: "改名" })
    socket.fire("system:error", { session_id: "meta-1", message: "出错了" })

    expect(events).toEqual(["start:meta-1", "updated:meta-1:改名", "error:meta-1:出错了"])
    expect(session.getState().status).toBe("failed")
  })
})

describe("Hub 配置", () => {
  it("forwards the recovery signal to the authenticated turn-commands GET", async () => {
    const command = { delivery_id: "historical", action: "map.add", payload: null }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([command]))
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      }))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "token", fetchImpl })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as unknown as ReturnType<BladeClient["socket"]>)
    vi.spyOn(client.sessions, "getSessionTurnsPage").mockResolvedValue({
      turns: [], nextBefore: null, currentMode: "executing",
    })
    vi.spyOn(client.sessions, "getSession").mockResolvedValue({} as Awaited<ReturnType<typeof client.sessions.getSession>>)

    await expect(client.sessions.getSessionTurnCommands("s/1")).resolves.toEqual([
      { deliveryId: "historical", action: "map.add", payload: null },
    ])

    const session = await client.hub.connect("s/1")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const [url, init] = fetchImpl.mock.calls[1]!
    expect(url).toBe("https://blade.example/api/sessions/s%2F1/turn-commands")
    expect(init?.method).toBe("GET")
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token")
    expect(init?.signal?.aborted).toBe(false)
    session.dispose()
    expect(init?.signal?.aborted).toBe(true)
  })

  it("关掉历史指令恢复后进入会话不再请求指令", async () => {
    const socket = new FakeSocket()
    const { client, getSessionTurnCommands } = makeClient(socket)
    const hub = new SessionHub(client)
    hub.configure({ restoreHistoricalCommands: false })
    await hub.connect("cmd-1")
    await settle()
    expect(getSessionTurnCommands).not.toHaveBeenCalled()
  })

  it("会话详情走宿主注入的取数：进入会话可复用缓存，重连必须取最新", async () => {
    const socket = new FakeSocket()
    const { client, getSession } = makeClient(socket)
    const hub = new SessionHub(client)
    const fetchSessionInfo = vi.fn(async () => ({ status: "completed" as const }))
    hub.configure({ fetchSessionInfo })
    await hub.connect("detail-1")
    expect(fetchSessionInfo).toHaveBeenCalledWith("detail-1", { fresh: false })

    socket.disconnect()
    socket.fire("disconnect")
    socket.connect()
    await settle()
    expect(fetchSessionInfo).toHaveBeenLastCalledWith("detail-1", { fresh: true })
    expect(getSession).not.toHaveBeenCalled()
  })

  it("只为产品事件要过连接的 Hub 在 socket 被替换后也会重连", () => {
    const first = new FakeSocket()
    const second = new FakeSocket()
    let current = first
    const client = { ...makeClient(first).client, socket: () => current } as unknown as BladeClient
    const hub = new SessionHub(client)
    hub.ensureConnected()
    expect(first.connected).toBe(true)
    current = second
    hub._handleSocketReplaced()
    expect(second.connected).toBe(true)
  })

  it("连接门控：扣住期间不连，放开后连一次", () => {
    const socket = new FakeSocket()
    const connect = vi.spyOn(socket, "connect")
    const hub = new SessionHub(makeClient(socket).client)
    hub.holdConnection()
    hub.ensureConnected()
    hub.ensureConnected()
    expect(connect).not.toHaveBeenCalled()
    hub.releaseConnection()
    expect(connect).toHaveBeenCalledTimes(1)
    expect(hub.getConnection()).toBe("connected")
  })
})

describe("历史修订号", () => {
  it("权威窗口提交递增 historyRevision，rewind 递增 timelineRevision", async () => {
    const socket = new FakeSocket()
    const turns = [makeTurn({ turn_id: "h-1", blocks: [textBlock("你好")] })]
    const session = await new SessionHub(makeClient(socket, { turns }).client).connect("rev-1")
    expect(session.getState().historyRevision).toBe(1)
    expect(session.getState().timelineRevision).toBe(0)

    socket.fire("session:rewind", { session_id: "rev-1", checkpoint_id: "cp-1" })
    await settle()
    expect(session.getState().timelineRevision).toBe(1)
    expect(session.getState().historyRevision).toBe(2)
  })

  it("turnUpdated 区分实时更新与订阅回放", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket).client).connect("turn-events-1")
    const sources: string[] = []
    session.on("turnUpdated", (event) => sources.push(`${event.turn.turn_id}:${event.source}`))
    socket.fire("turn:events", {
      session_id: "turn-events-1",
      events: [{ type: "loop:turn", payload: { loop_name: "root", turn: 1, turn_id: "t-live" } }],
    }, () => undefined)
    expect(sources).toEqual(["t-live:live"])
  })

  it("连续文本回合只提交一次，并按旧顺序跨越工具、计划和工作区事件", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const session = await hub.connect("batch")
    const events: string[] = []
    let plainCommits = 0
    const turnIds = () => session.getState().turns.map((turn) => turn.turn_id)
    session.subscribe(() => {
      if (!events.length && turnIds().length) plainCommits += 1
    })
    session.on("turnUpdated", ({ turn, source }) => {
      events.push(`turn:${turn.turn_id}:${source}`)
      if (turn.turn_id === "plan") events.push(`plan:${session.getState().activePlan?.plan_id}`)
    })
    session.on("message", ({ turn }) => events.push(`message:${turn.turn_id}`))
    session.on("toolCall", ({ toolCall }) => events.push(`call:${toolCall.id}`))
    session.on("toolResult", ({ toolCall, source }) => events.push(`result:${toolCall.id}:${source}`))
    session.on("modeChange", ({ mode }) => events.push(`mode:${mode}`))
    session.on("taskListUpdated", () => events.push(`tasks:${turnIds().includes("discard-me")}`))
    session.on("workspaceChanged", ({ paths }) =>
      events.push(`workspace:${paths?.join(",") ?? ""}:${turnIds().includes("discard-me")}`),
    )
    const reply = (id: string): RawEvent[] => [
      { type: "loop:turn", payload: { turn_id: id } },
      { type: "llm:response:done", payload: { content: id } },
    ]
    const plan = makeTurn({ turn_id: "plan", sequence: 20, blocks: [
      { type: "plan_update", content: { plan_id: "p", phase: "draft", revision: 1, title: "计划", nodes: [] } },
      { type: "mode_change", content: { from: "executing", to: "planning" } },
    ] })
    socket.fire("turn:events", { session_id: "batch", replayed: true, events: [
      ...reply("hello"), ...reply("discard-me"),
      { type: "log:notification", payload: { event: { type: "task:updated", payload: { tasks: [] } } } },
      { type: "turn:discard", payload: { turn_id: "discard-me" } },
      { type: "workspace:changed", payload: { paths: ["file.txt"] } },
      { type: "turn:snapshot", payload: { turn: plan } },
      { type: "loop:turn", payload: { turn_id: "tools" } },
      { type: "llm:response:done", payload: { tool_calls: [{ id: "check", function: { name: "Bash", arguments: "{}" } }] } },
      { type: "tool:result:done", payload: { tool_call_id: "check", content: "OK" } },
      ...reply("after-a"), ...reply("after-b"),
    ] })
    expect(plainCommits).toBe(1)
    expect(events).toEqual([
      "turn:hello:bootstrap_replay", "message:hello", "turn:discard-me:bootstrap_replay", "message:discard-me",
      "tasks:true", "workspace::false", "workspace:file.txt:false",
      "turn:plan:bootstrap_replay", "plan:p", "mode:planning", "message:plan",
      "turn:tools:bootstrap_replay", "call:check", "result:check:bootstrap_replay", "message:tools",
      "turn:after-a:bootstrap_replay", "message:after-a", "turn:after-b:bootstrap_replay", "message:after-b",
    ])
    const raw = makeTurn({ turn_id: "after-b", sequence: 100, blocks: [textBlock("raw final")],
      tool_calls: [makeToolCall({ id: "raw", status: "done" })] })
    socket.fire("turn:end", { ...raw, session_id: "batch" })
    expect(turnIds()).toEqual(["hello", "plan", "tools", "after-a", "after-b"])
    expect(session.getState().messages.at(-1)?.content).toBe("raw final")
    expect(events.slice(-3)).toEqual(["turn:after-b:live", "call:raw", "result:raw:live"])
    session.dispose()
  })
})

describe("历史重载后校准运行状态", () => {
  it("rewind 等改写后重载历史，服务端说已空闲时清掉残留的运行中，且不要求重发终态", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket).client).connect("reload-1")
    socket.fire("chat:start", { session_id: "reload-1" })
    expect(session.getState().isStreaming).toBe(true)

    socket.ackResponses["session:subscribe"] = { ok: true, is_running: false }
    await session.reloadHistory()
    await settle()

    expect(session.getState().isStreaming).toBe(false)
    const last = socket.subscribes("reload-1").at(-1)?.data as { resume?: boolean }
    expect(last.resume).toBeUndefined()
    expect(session.getState().timelineRevision).toBe(1)
  })
})





describe("鉴权忙碌重试", () => {
  it("只有状态订阅、没有完整会话时也按服务端建议重试连接", async () => {
    vi.useFakeTimers()
    try {
      const socket = new FakeSocket()
      const connect = vi.spyOn(socket, "connect").mockImplementation(() => undefined)
      const hub = new SessionHub(makeClient(socket).client)
      hub.watchStatus("bg-auth")
      expect(connect).toHaveBeenCalledTimes(1)
      socket.fire("connect_error", Object.assign(new Error("auth_busy"), { data: { code: "auth_busy", status: 429, retry_after: 1 } }))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(connect.mock.calls.length).toBeGreaterThanOrEqual(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("runner log subscriptions (production Python events have no cursor)", () => {
  it("AgentSession sends the durable cursor only after a valid record and restores canonical turns", async () => {
    const socket = new FakeSocket()
    const { client, getSessionTurnsPage } = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("log-full")
    expect(socket.subscribes("log-full")[0].data).not.toHaveProperty("after_log_seq")
    const finalTurn = makeTurn({ turn_id: "persisted", blocks: [textBlock("完整回复")] })
    socket.fire("turn:events", {
      session_id: "log-full",
      events: [{ type: "log:record", log_seq: 7, payload: { events: [
        { type: "turn:snapshot", payload: { turn: finalTurn } },
      ] } }],
    })
    expect(session.getState().turns).toEqual([finalTurn])
    await session._rejoinAfterReconnect()
    const joins = socket.subscribes("log-full").filter((entry) => (entry.data as { resume?: boolean }).resume)
    expect(joins.at(-1)?.data).toHaveProperty("after_log_seq", 7)
    getSessionTurnsPage.mockResolvedValue({ turns: [finalTurn], nextBefore: null, currentMode: "executing" })
    socket.fire("turn:events", {
      session_id: "log-full",
      events: [{ type: "loop:turn", payload: { loop_name: "root", turn: 1, turn_id: "temporary" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "未完成输出" } }],
    })
    await settle()
    expect(session.getState().turns.some((turn) => turn.turn_id === "temporary")).toBe(true)
    socket.fire("turn:events", { session_id: "log-full", events: [{ type: "log:retract", payload: {} }] })
    await settle()
    expect(session.getState().turns).toEqual([finalTurn])
    const reads = getSessionTurnsPage.mock.calls.length
    socket.fire("turn:events", { session_id: "log-full", events: [{ type: "log:record", log_seq: 20,
      payload: { events: [], epoch: 1 } }] })
    await settle()
    expect(getSessionTurnsPage.mock.calls.length).toBeGreaterThan(reads)
    getSessionTurnsPage.mockRejectedValueOnce(new Error("offline"))
    socket.fire("turn:events", { session_id: "log-full", events: [{ type: "log:record", log_seq: 21,
      payload: { events: [], epoch: 2 } }] })
    await settle()
    const failed = getSessionTurnsPage.mock.calls.length
    socket.fire("turn:events", { session_id: "log-full", events: [{ type: "log:record", log_seq: 22,
      payload: { events: [] } }] })
    await settle()
    expect(getSessionTurnsPage.mock.calls.length).toBe(failed + 1)
    socket.fire("turn:events", { session_id: "log-full", events: [{ type: "log:record", log_seq: 23,
      payload: { events: [] } }] })
    await settle()
    expect(getSessionTurnsPage.mock.calls.length).toBe(failed + 1)
  })

  it.each([
    { outcome: "success", newer: "epoch" },
    { outcome: "false", newer: "epoch" },
    { outcome: "false", newer: "epoch", retryFails: true },
    { outcome: "throw", newer: "retract" },
    { outcome: "false", newer: "none" },
    { outcome: "throw", newer: "none" },
  ] satisfies Array<{ outcome: "success" | "false" | "throw"; newer: "epoch" | "retract" | "none"; retryFails?: boolean }>)("reload $outcome with $newer pending (retry failure: $retryFails) preserves progress without spinning", async ({ outcome, newer, retryFails = false }) => {
    const socket = new FakeSocket()
    const oldTurn = makeTurn({ turn_id: "removed", blocks: [textBlock("旧分支")] })
    const { client, getSessionTurnsPage } = makeClient(socket, { turns: [oldTurn] })
    const session = await new SessionHub(client).connect("log-reload")
    const latestTurn = makeTurn({ turn_id: "latest", blocks: [textBlock("新分支")] })
    getSessionTurnsPage.mockResolvedValue({ turns: [latestTurn], nextBefore: null, currentMode: "executing" })
    let finish: () => void = () => undefined
    const reload = vi.spyOn(session as unknown as { reloadHistoryWindow(): Promise<boolean> }, "reloadHistoryWindow")
    if (outcome === "throw") {
      reload.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        finish = () => reject(new Error("reload failed"))
      }))
    } else {
      getSessionTurnsPage.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === "false" ? reject(new Error("offline"))
          : resolve({ turns: [oldTurn], nextBefore: null, currentMode: "executing" })
      }))
    }
    if (retryFails) getSessionTurnsPage.mockRejectedValueOnce(new Error("still offline"))
    socket.fire("turn:events", { session_id: "log-reload", events: [{ type: "log:retract", payload: {} }] })
    await settle()
    if (newer !== "none") {
      socket.fire("turn:events", { session_id: "log-reload", events: [newer === "epoch"
        ? { type: "log:record", log_seq: 20, payload: { events: [], epoch: 1 } }
        : { type: "log:retract", payload: {} }] })
    }
    expect(reload).toHaveBeenCalledTimes(1)
    finish()
    await settle()
    expect(reload).toHaveBeenCalledTimes(newer === "none" ? 1 : 2)
    expect(session.getState().turns).toEqual(newer === "none" || retryFails ? [oldTurn] : [latestTurn])
    socket.fire("turn:events", { session_id: "log-reload", events: [{ type: "log:record", log_seq: 21, payload: { events: [] } }] })
    await settle()
    expect(reload).toHaveBeenCalledTimes(retryFails ? 3 : 2)
    expect(session.getState().turns).toEqual([latestTurn])
    session.dispose()
  })

  it.each(["token", "baseUrl"] as const)("does not continue an old identity's pending reload after changing $0", async (identity) => {
    const socket = new FakeSocket()
    const { client: stub, getSessionTurnsPage } = makeClient(socket)
    const client = new BladeClient({ baseUrl: "http://test.local", token: "old", fetchImpl: async () => Response.json({ items: [] }) })
    Object.assign(client.sessions, stub.sessions)
    vi.spyOn(client, "socket").mockReturnValue(socket as unknown as ReturnType<BladeClient["socket"]>)
    const oldSession = await client.hub.connect("same-id")
    const reload = vi.spyOn(oldSession as unknown as { reloadHistoryWindow(): Promise<boolean> }, "reloadHistoryWindow")
    let fail: () => void = () => undefined
    getSessionTurnsPage.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new Error("old request failed"))
    }))
    const retract = { session_id: "same-id", events: [{ type: "log:retract", payload: {} }] }
    socket.fire("turn:events", retract)
    await settle()
    socket.fire("turn:events", retract)
    if (identity === "token") client.setToken("new")
    else client.setBaseUrl("http://new.local")
    const newSession = await client.hub.connect("same-id")
    expect(oldSession.isDisposed).toBe(true)
    expect(newSession).not.toBe(oldSession)
    const reads = getSessionTurnsPage.mock.calls.length
    fail()
    await settle()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(getSessionTurnsPage).toHaveBeenCalledTimes(reads)
    expect(newSession.getState().turns).toEqual([])
    socket.fire("turn:events", retract)
    await settle()
    expect(getSessionTurnsPage).toHaveBeenCalledTimes(reads + 1)
    client.hub.disposeAll()
  })

  it("SessionHub preserves independent cursors in batch status reconnect and avoids duplicate terminal events", () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket).client)
    const ended = vi.fn()
    hub.on("runEnded", ended)
    hub.watchStatus("log-a")
    hub.watchStatus("log-b")
    const event = { session_id: "log-a", replayed: true, events: [{ type: "log:record", log_seq: 12,
      payload: { events: [{ type: "chat:end", payload: { status: "completed" } }] } }] }
    socket.fire("turn:events", event)
    socket.fire("turn:events", event)
    socket.fire("turn:events", { session_id: "log-b", events: [{ type: "log:record", log_seq: 30,
      payload: { events: [] } }] })
    expect(ended).toHaveBeenCalledOnce()
    expect(ended.mock.calls[0][0]).toMatchObject({ sessionId: "log-a", replayed: true })
    socket.fire("connect")
    const batch = socket.emitted.filter((entry) => entry.event === "session:subscribe_batch").at(-1)
    expect(batch?.data).toEqual({ sessions: [
      { session_id: "log-a", mode: "status", event_format: "log", after_log_seq: 12 },
      { session_id: "log-b", mode: "status", event_format: "log", after_log_seq: 30 },
    ] })
  })
})

it("runner durable notifications update side data without duplicating turns or restarting a completed run", async () => {
  const socket = new FakeSocket()
  const hub = new SessionHub(makeClient(socket).client)
  const session = await hub.connect("log-notification")
  const background = vi.fn()
  const tasks = vi.fn()
  session.on("backgroundTask", background)
  session.on("taskListUpdated", tasks)
  const workspace = vi.fn()
  session.on("workspaceChanged", workspace)
  const finalTurn = makeTurn({ turn_id: "final", blocks: [textBlock("已完成")] })
  socket.fire("turn:events", { session_id: "log-notification", events: [{
    type: "log:record", log_seq: 18, payload: { events: [
      { type: "turn:snapshot", payload: { turn: finalTurn } },
      { type: "log:notification", payload: { event: { type: "task:updated", payload: { tasks: [{ id: "task-1" }] } } } },
      { type: "log:notification", payload: { event: { type: "bg:tasks_completed", payload: {
        tasks: [{ task_id: "bg-1", status: "cancelled", failure_reason: "用户停止", exit_code: null }],
      } } } },
      { type: "log:notification", payload: { event: { type: "workspace:changed", payload: {
        paths: ["a.txt"], workspace_change: { to: "/workspace/project" },
      } } } },
    ] },
  }] })
  expect(session.getState().turns).toEqual([finalTurn])
  expect(session.getState().isStreaming).toBe(false)
  expect(tasks).toHaveBeenCalledWith({ tasks: [{ id: "task-1" }] })
  expect(background.mock.calls[0][0]).toMatchObject({ id: "bg-1", status: "cancelled", exitCode: null })
  expect(workspace).toHaveBeenCalledWith({ paths: ["a.txt"], workspacePath: "/workspace/project" })
})

describe("unconsumed input preparation", () => {
  it("restores the same safe issue in live/replay and clears only the admitted execution", async () => {
    const issue = { requestId: "request-one", runId: "run-one", code: "sandbox_capacity_unavailable", message: "请联系管理员；输入已保留，正在等待恢复。" }
    for (const replayed of [false, true]) {
      const socket = new FakeSocket()
      const { client } = makeClient(socket)
      const hub = new SessionHub(client)
      const session = await hub.connect("capacity-session")
      const send = (seq: number, runId: string, error: typeof issue | null) => socket.fire("turn:events", {
        session_id: "capacity-session", replayed, events: [{ type: "log:record", log_seq: seq, payload: { events: [
          { type: "chat:preparation", payload: { run_id: runId, preparation_error: error } },
        ] } }],
      })
      send(2, "run-one", issue)
      expect(session.getState().preparationError).toEqual(issue)
      expect(session.getState().isStreaming).toBe(false)
      expect(session.getState().lastRun).toBeNull()
      send(3, "unrelated", null)
      expect(session.getState().preparationError).toEqual(issue)
      send(4, "run-one", null)
      expect(session.getState().preparationError).toBeNull()
      send(2, "run-one", issue)
      expect(session.getState().preparationError).toBeNull()
      send(5, "run-two", { ...issue, requestId: "request-two", runId: "run-two" })
      expect(session.getState().preparationError?.requestId).toBe("request-two")
      send(6, "run-one", null)
      expect(session.getState().preparationError?.requestId).toBe("request-two")
      hub.disposeAll()
    }
  })
})
