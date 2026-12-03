import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import type { PlanDocument } from "../src/schemas/plan"
import type { TurnProjection } from "../src/schemas/projection"
import type { HistoricalCommand, SessionTurnsPage } from "../src/resources/sessions"
import { BladeApiError } from "../src/rest"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"
import { prependOlder, replaceWindow } from "../src/session/history-page"
import { makeTurn, textBlock } from "./factories"
import type { RawEvent } from "../src/shared/projection"

const turn = (id: string, sequence: number, text = id) =>
  makeTurn({ turn_id: id, sequence, blocks: [textBlock(text)] })

const commandEvents = (withToolCallId = true) => [
  ...(withToolCallId
    ? [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "command-owner" } },
        {
          type: "llm:tool_call:created",
          payload: {
            loop_name: "root",
            id: "tool-1",
            function: { name: "map", arguments: "{}" },
          },
        },
      ]
    : []),
  ...["raw-command-1", "raw-command-2"].map((deliveryId) => ({
    type: "loop:tool_bridge",
    payload: {
      loop_name: "root",
      delivery_id: deliveryId,
      ...(withToolCallId ? { tool_call_id: "tool-1" } : {}),
      bridge: { action: "map.add", payload: { id: 1 } },
    },
  })),
]

const historicalCommands = (withToolCallId = true) => [
  {
    deliveryId: "raw-command-1",
    toolCallId: withToolCallId ? "tool-1" : undefined,
    action: "map.add",
    payload: { id: 1 },
  },
  {
    deliveryId: "raw-command-2",
    toolCallId: withToolCallId ? "tool-1" : undefined,
    action: "map.add",
    payload: { id: 1 },
  },
]

function deferredCommands() {
  let resolve!: (commands: HistoricalCommand[]) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<HistoricalCommand[]>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

function runtime(
  fetchTurnsPage: SessionRuntime["fetchTurnsPage"],
): SessionRuntime {
  return {
    emitEvent: vi.fn(),
    emitWithAck: vi.fn(async () => ({ ok: true, is_running: false })),
    ensureConnected: vi.fn(),
    fetchTurnsPage,
    fetchTurnIndex: vi.fn(async (sessionId: string) => ({ sessionId, items: [] })),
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
  }
}

describe("projected history page reducer", () => {
  it("projects the same plan over log and REST and clears it on retraction", async () => {
    const draft: PlanDocument = {
      plan_id: "p1", revision: 1, phase: "draft", title: "核对账单",
      nodes: [{ id: "check", label: "核对账单", status: "pending" }],
    }
    const running: PlanDocument = { ...draft, revision: 2, phase: "executing" }
    const planTurn = (plan: PlanDocument) => makeTurn({
      turn_id: `plan-${plan.revision}`, sequence: plan.revision,
      blocks: [{ type: "plan_update", content: plan }],
    })
    const oldWindow = projectedPage([planTurn(draft)])
    let page: SessionTurnsPage = { ...projectedPage([], { nextBefore: "older" }), currentMode: "planning" }
    const dependencies = runtime(async (_id, query) => query?.before ? oldWindow : page)
    dependencies.fetchSessionInfo = async () => ({ active_plan: draft, active_branch_tip: "draft-tip" })
    const live = new AgentSession("s1", dependencies, "connected")
    await live._bootstrap()
    expect(live.getState()).toMatchObject({ activePlan: draft, activeBranchTip: "draft-tip", turns: [] })

    const record: RawEvent = { type: "log:record", log_seq: 1, payload: {
      kind: "plan_update", events: [{ type: "turn:snapshot", payload: { turn: planTurn(running) } }],
    } }
    live._handleTurnEvents([record, record])
    expect(live.getState().turns).toEqual([planTurn(running)])
    expect(live.getState().activePlan).toEqual(running)

    const historyDeps = runtime(async () => projectedPage([planTurn(running)]))
    const history = new AgentSession("history", historyDeps, "connected")
    await history._bootstrap()
    expect(history.getState().messages).toEqual(live.getState().messages)
    expect(history.getState().activePlan).toEqual(live.getState().activePlan)

    await live.loadOlderHistory()
    expect(live.getState().activePlan).toEqual(running)
    page = { ...projectedPage([planTurn(draft)]), currentMode: "planning" }
    live._handleTurnEvents([{
      type: "log:retract", payload: { active_plan: draft, active_branch_tip: "previous-tip" },
    }])
    expect(live.getState()).toMatchObject({ activePlan: draft, activeBranchTip: "previous-tip" })
    page = { ...projectedPage([]), currentMode: "planning" }
    live._handleTurnEvents([{
      type: "log:retract", payload: { active_plan: null, active_branch_tip: "before-plan" },
    }])
    await vi.waitFor(() => expect(live.getState().turns).toEqual([]))
    expect(live.getState()).toMatchObject({ activePlan: null, activeBranchTip: "before-plan" })

    live.dispose()
    history.dispose()
  })

  it("approves exactly the displayed draft through durable chat:append", async () => {
    const draft: PlanDocument = { plan_id: "p1", revision: 3, phase: "draft", title: "核对账单", nodes: [] }
    const emit = vi.fn<SessionRuntime["emitWithAck"]>(async (event) => event === "session:subscribe"
      ? { ok: true }
      : { status: "ok", delivery: { status: "accepted", item_id: "item" } })
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.emitWithAck = emit
    dependencies.fetchSessionInfo = async () => ({ active_plan: draft, active_branch_tip: "tip" })
    const session = new AgentSession("s1", dependencies, "connected")

    const receipt = await session.approvePlan(draft)
    expect(receipt).toMatchObject({ status: "accepted", itemId: "item" })
    expect(emit).toHaveBeenCalledWith("chat:append", {
      session_id: "s1",
      client_request_id: receipt.requestId,
      message: "确认计划并开始执行。",
      options: expect.objectContaining({
        mode_override: "executing",
        queue_when_running: true,
        approve_plan: { plan_id: "p1", revision: 3, expected_branch_tip: "tip" },
      }),
    }, expect.any(Number))
    const [, wire] = emit.mock.calls.find(([event]) => event === "chat:append")!
    expect(wire).not.toHaveProperty("options.branch_tip")
    expect(await session.approvePlan({ ...draft, revision: 2 })).toMatchObject({
      status: "rejected", message: "计划已更新，请重新确认",
    })
    // A different branch may have an independently edited draft at the same revision.
    expect(await session.approvePlan({ ...draft, title: "其他分支的草稿" })).toMatchObject({
      status: "rejected", message: "计划已更新，请重新确认",
    })
    expect(emit.mock.calls.filter(([event]) => event === "chat:append")).toHaveLength(1)
    session.dispose()
  })

  it.each(["continuous", "gap", "retract", "epoch", "bare", "reconnect", "replay", "compaction"] as const)(
    "reconciles terminal history only when needed (%s)", async (scenario) => {
      const fetch = vi.fn(async () => projectedPage([]))
      const session = new AgentSession("s1", runtime(fetch), "connected")
      await session._bootstrap()
      const terminal = { type: "chat:end", payload: { status: "completed", chat_run_id: "run" } }
      const record = (log_seq: number, kind: string, events: RawEvent[], epoch?: number): RawEvent =>
        ({ type: "log:record", log_seq, payload: { kind, events, epoch } })
      session._handleTurnEvents([record(1, "run_start", [{ type: "chat:start", payload: { chat_run_id: "run" } }])])
      session._handleTurnEvents([record(2, "message", [{ type: "turn:snapshot", payload: { turn: turn("done", 1) } }])])
      const events: RawEvent[] = [
        ...(scenario === "retract" ? [{ type: "log:retract", payload: {} }] : []),
        ...(scenario === "epoch" ? [record(3, "truncate", [], 1)] : []),
        ...(scenario === "compaction" ? [{ type: "compaction:start", payload: { compaction_id: "c" } }] : []),
        ...(scenario === "replay" ? [{ type: "replay:start", payload: { playback_id: "p" } }] : []),
        scenario === "bare" ? terminal : record(scenario === "gap" || scenario === "epoch" ? 4 : 3, "run_end", [terminal]),
      ]
      session._handleTurnEvents(events, scenario === "reconnect")
      expect(session.getState().isStreaming).toBe(false)
      if (scenario === "continuous") {
        expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["done"])
        expect(fetch).toHaveBeenCalledTimes(1)
      } else {
        await vi.waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThan(1))
      }
      session.dispose()
    },
  )

  it("settles a Go-generated durable run with no terminal history request", async () => {
    const { frames } = JSON.parse(readFileSync(new URL("./fixtures/chat-consistency/samples/text-reply.json", import.meta.url), "utf8")) as {
      frames: Array<{ event: string; data: { events?: RawEvent[] } }>
    }
    const fetch = vi.fn(async () => projectedPage([]))
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()
    const chatEnd = vi.fn()
    session.on("chatEnd", chatEnd)
    const records = frames.flatMap(({ data }) => data.events?.filter((event) => event.type === "log:record") ?? [])
    expect(records.at(-1)?.payload.kind).toBe("run_end")
    for (const record of records) session._handleTurnEvents([record])
    expect(chatEnd).toHaveBeenCalledOnce()
    expect(session.getState().status).toBe("completed")
    expect(session.getState().messages.at(-1)?.role).toBe("assistant")
    expect(fetch).toHaveBeenCalledTimes(1)
    session.dispose()
  })

  it("standalone commands preserve both idle and active chat state", async () => {
    const session = new AgentSession("s1", runtime(async () => projectedPage([])), "connected")
    await session._bootstrap()
    const received: unknown[] = []
    session.onCommand("installSkill", (payload) => received.push(payload))
    for (const active of [false, true]) {
      if (active) session._handleChatStart()
      const before = session.getState()
      session._handleTurnEvents([{ type: "loop:tool_bridge", payload: {
        loop_name: "root", delivery_id: `upload-${active}`,
        tool_call_id: "", bridge: { action: "installSkill", payload: { active } },
      } }])
      expect(session.getState()).toBe(before)
      expect(session.getState().isStreaming).toBe(active)
      expect(session.getState().turns).toEqual([])
    }
    expect(received).toEqual([{ active: false }, { active: true }])
    session.dispose()
  })

  it.runIf(Boolean(process.env.BLADE_UPLOAD_COMMAND_PARITY))("actual upload command survives public raw delivery and reconnect once", async () => {
    const artifact = JSON.parse(readFileSync(process.env.BLADE_UPLOAD_COMMAND_PARITY!, "utf8")) as {
      live: Array<{ events: RawEvent[]; replayed?: boolean }>
      reconnect: Array<{ events: RawEvent[]; replayed?: boolean }>
      commands: Array<{ delivery_id: string; tool_call_id?: string; action: string; payload: unknown }>
      turns: { turns: TurnProjection[] }
    }
    const commands = artifact.commands.map((command) => ({
      deliveryId: command.delivery_id, toolCallId: command.tool_call_id || undefined,
      action: command.action, payload: command.payload,
    }))
    const dependencies = runtime(async () => projectedPage(artifact.turns.turns))
    let commandSnapshot = commands.slice(0, 1)
    dependencies.fetchCommands = vi.fn(async () => commandSnapshot)
    const session = new AgentSession("session01", dependencies, "connected")
    const received: unknown[] = []
    session.onCommand("installSkill", (payload) => received.push(payload))
    await session._bootstrap()
    await vi.waitFor(() => expect(received).toEqual([commands[0]!.payload]))
    for (const batch of artifact.live) session._handleTurnEvents(batch.events, batch.replayed)
    expect(received).toEqual([commands[0]!.payload])
    expect(session.getState().isStreaming).toBe(false)
    commandSnapshot = commands
    await session._rejoinAfterReconnect()
    for (const batch of artifact.reconnect) {
      session._handleTurnEvents(batch.events, batch.replayed)
      session._handleTurnEvents(batch.events, batch.replayed)
    }
    await vi.waitFor(() => expect(received).toEqual(commands.map((command) => command.payload)))
    expect(session.getState().turns).toEqual([])
    expect(session.getState().isStreaming).toBe(false)
    session.dispose()
  })

  it("prepend uses page ordering but never rolls back current live content", () => {
    const result = prependOlder(
      [turn("t2", 20, "live"), turn("t3", 30)],
      [turn("t1", 10), turn("t2", 12, "stale")],
    )
    expect(result.map((item) => item.turn_id)).toEqual(["t1", "t2", "t3"])
    expect(result[1]?.sequence).toBe(12)
    expect(result[1]?.blocks[0]?.content).toBe("live")
  })

  it("authoritative replace drops old window and retains only newer live writes", () => {
    const revisions = new Map([["live", 4], ["old", 2]])
    const result = replaceWindow(
      [turn("old", 1), turn("live", 9, "new")],
      [turn("page", 8)],
      3,
      { current: 4, byTurnId: revisions },
    )
    expect(result.map((item) => item.turn_id)).toEqual(["page", "live"])
  })

  it("retains an optimistic user outside an unrelated historical user page", () => {
    const optimistic = makeTurn({
      turn_id: "local-user-request-new",
      role: "user",
      sequence: 9,
      blocks: [textBlock("new")],
    })
    const oldUser = makeTurn({
      turn_id: "old-user",
      role: "user",
      sequence: 1,
      blocks: [textBlock("old")],
    })

    const result = replaceWindow([optimistic], [oldUser], 0, {
      current: 0,
      byTurnId: new Map(),
    })

    expect(result.map((item) => item.turn_id)).toEqual([
      "old-user",
      "local-user-request-new",
    ])
    expect(result[0]?.client_render_id).toBeUndefined()
  })
})

describe("AgentSession projected paging", () => {
  it("never sends an optimistic user ID as an authoritative history anchor", async () => {
    const fetch = vi.fn<SessionRuntime["fetchTurnsPage"]>(async () => projectedPage([]))
    const dependencies = runtime(fetch)
    dependencies.emitWithAck = vi.fn(async (event) =>
      event === "chat:append" ? { status: "ok", delivery: { status: "accepted", item_id: "one", queue_status: "pending" } } : { ok: true, is_running: false },
    )
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()
    await expect(session.send("pwd")).resolves.toMatchObject({ status: "accepted" })
    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(fetch).toHaveBeenNthCalledWith(2, "s1", undefined, undefined)
  })

  it("loads recent first and prepends older exactly once", async () => {
    const fetch = vi.fn(async (_sessionId: string, query?: { before?: string }) =>
      query?.before === "t3"
        ? { turns: [turn("t1", 1), turn("t2", 2)], nextBefore: null, currentMode: "planning" as const }
        : { turns: [turn("t3", 3), turn("t4", 4)], nextBefore: "t3", currentMode: "planning" as const },
    )
    const session = new AgentSession("s1", runtime(fetch), "connected")

    await session._bootstrap()
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["t3", "t4"])
    expect(session.hasOlderHistory).toBe(true)

    await Promise.all([session.loadOlderHistory(), session.loadOlderHistory()])
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual([
      "t1", "t2", "t3", "t4",
    ])
    expect(session.hasOlderHistory).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("reseeds batched increments from the paged and rewound history window", async () => {
    const older = turn("older", 1)
    const recent = turn("recent", 2)
    let currentPage = projectedPage([recent], { nextBefore: "recent" })
    const session = new AgentSession("batch-window", runtime(async (_id, query) =>
      query?.before ? projectedPage([older]) : currentPage,
    ), "connected")
    await session._bootstrap()
    const advance = (ids: string[]) => session._handleTurnEvents(ids.map((id) => ({
      type: "llm:first_token:delivered", payload: { turn_id: id, first_token_delivery_ms: 12 },
    })))
    await session.loadOlderHistory()
    advance(["recent", "older"])
    expect(session.getState().turns.map(({ turn_id, first_token_delivery_ms }) =>
      [turn_id, first_token_delivery_ms],
    )).toEqual([["older", 12], ["recent", 12]])

    currentPage = projectedPage([older, turn("replacement", 2)])
    const revision = session.getState().historyRevision
    session._handleRewind("checkpoint")
    await vi.waitFor(() => expect(session.getState().historyRevision).toBe(revision + 1))
    advance(["older", "recent", "replacement"])
    expect(session.getState().turns.map(({ turn_id, first_token_delivery_ms }) =>
      [turn_id, first_token_delivery_ms],
    )).toEqual([["older", 12], ["replacement", 12]])
    session.dispose()
  })

  it("releases an older-page request when repair publishes a new cursor", async () => {
    type Page = SessionTurnsPage
    let resolveStaleOlder!: (page: Page) => void
    let resolveRepair!: (page: Page) => void
    let resolveRepairedOlder!: (page: Page) => void
    const staleOlder = new Promise<Page>((resolve) => { resolveStaleOlder = resolve })
    const repair = new Promise<Page>((resolve) => { resolveRepair = resolve })
    const repairedOlder = new Promise<Page>((resolve) => { resolveRepairedOlder = resolve })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce({
        turns: [turn("recent", 3)],
        nextBefore: "cursor-a",
        currentMode: "executing",
      })
      .mockReturnValueOnce(staleOlder)
      .mockReturnValueOnce(repair)
      .mockReturnValueOnce(repairedOlder)
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    const staleRequest = session.loadOlderHistory()
    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    resolveRepair({
      turns: [turn("repaired", 4)],
      nextBefore: "cursor-b",
      currentMode: "executing",
    })
    await vi.waitFor(() => expect(session.getState().nextBefore).toBe("cursor-b"))

    const repairedRequest = session.loadOlderHistory()
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenNthCalledWith(4, "s1", { before: "cursor-b" }),
    )

    resolveStaleOlder(projectedPage([turn("stale", 1)]))
    await staleRequest
    expect(session.getState().loadingOlder).toBe(true)

    resolveRepairedOlder({
      turns: [turn("older", 2)],
      nextBefore: null,
      currentMode: "executing",
    })
    await repairedRequest
    expect(session.getState().loadingOlder).toBe(false)
    expect(session.getState().turns.map(({ turn_id }) => turn_id)).toEqual([
      "older",
      "repaired",
    ])
  })

  it("carries a sentinel trigger through a queued repair failure", async () => {
    type Page = SessionTurnsPage
    let resolveFirstRepair!: (page: Page) => void
    let rejectFinalRepair!: (error: Error) => void
    const firstRepair = new Promise<Page>((resolve) => { resolveFirstRepair = resolve })
    const finalRepair = new Promise<Page>((_resolve, reject) => { rejectFinalRepair = reject })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce({
        turns: [turn("recent", 3)],
        nextBefore: "cursor-a",
        currentMode: "executing",
      })
      .mockReturnValueOnce(firstRepair)
      .mockReturnValueOnce(finalRepair)
      .mockResolvedValueOnce({
        turns: [turn("older", 2)],
        nextBefore: null,
        currentMode: "executing",
      })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })
    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    resolveFirstRepair({
      turns: [turn("repaired", 4)],
      nextBefore: "cursor-b",
      currentMode: "executing",
    })

    const carriedSentinel = session.loadOlderHistory()
    rejectFinalRepair(new Error("temporary repair failure"))
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenNthCalledWith(4, "s1", { before: "cursor-b" }),
    )
    await carriedSentinel

    expect(session.getState().turns.map(({ turn_id }) => turn_id)).toEqual([
      "older",
      "repaired",
    ])
  })

  it("locateEntry 按 entry_id 换窗口，timeline 被重写时不落地", async () => {
    type Page = SessionTurnsPage
    let resolveLate!: (page: Page) => void
    const late = new Promise<Page>((resolve) => {
      resolveLate = resolve
    })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("recent", 3)]))
      .mockResolvedValueOnce({
        turns: [turn("target", 1), turn("live", 2)],
        nextBefore: "target",
        currentMode: "executing",
      })
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce(projectedPage([turn("rewound", 9)]))
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    await expect(session.locateEntry("target")).resolves.toBe(true)
    expect(fetch).toHaveBeenLastCalledWith(
      "s1",
      { fromEntryId: "target" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["target", "live"])
    expect(session.getState().nextBefore).toBe("target")

    // 定位在途（请求已经发出）时 timeline 被重写：这份响应属于旧时间线，
    // 不能换掉 rewind 之后那份窗口。
    const pending = session.locateEntry("target")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    session._handleRewind("checkpoint-1")
    resolveLate(projectedPage([turn("stale", 1)]))
    await expect(pending).resolves.toBe(false)
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["rewound"])
  })

  it("cancelPendingLocate 让在途定位不再提交，窗口保持原样", async () => {
    type Page = SessionTurnsPage
    let resolveLate!: (page: Page) => void
    const late = new Promise<Page>((resolve) => {
      resolveLate = resolve
    })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(
        projectedPage([turn("recent", 3)], { nextBefore: "older-anchor" }),
      )
      .mockReturnValueOnce(late)
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    const pending = session.locateEntry("target")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const signal = (fetch.mock.calls[1]?.[2] as RequestInit | undefined)?.signal
    expect(signal?.aborted).toBe(false)
    session.cancelPendingLocate()
    expect(signal?.aborted).toBe(true)
    resolveLate(projectedPage([turn("target", 1)]))

    await expect(pending).resolves.toBe(false)
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["recent"])
    expect(session.getState().nextBefore).toBe("older-anchor")
  })

  it("rewind 会中止在途定位，改写后的窗口不必等它跑完", async () => {
    type Page = SessionTurnsPage
    let rejectStalled!: (error: Error) => void
    const stalled = new Promise<Page>((_resolve, reject) => {
      rejectStalled = reject
    })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("recent", 3)]))
      .mockReturnValueOnce(stalled)
      .mockResolvedValueOnce(projectedPage([turn("rewound", 9)]))
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    void session.locateEntry("target")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const signal = (fetch.mock.calls[1]?.[2] as RequestInit | undefined)?.signal
    signal?.addEventListener("abort", () => rejectStalled(new Error("aborted")))

    // rewind 把在途定位中止掉：它已经属于旧 timeline，不该继续占着替换队列，
    // 否则改写后的权威窗口要排在后面等它。
    session._handleRewind("checkpoint-1")

    expect(signal?.aborted).toBe(true)
    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["rewound"]),
    )
  })





















  it("权威刷新按当前窗口第一条发言取窗口", async () => {
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("older", 1), turn("recent", 9)]))
      .mockResolvedValueOnce({
        turns: [turn("older", 1), turn("recent", 9), turn("latest", 10)],
        nextBefore: "older",
        currentMode: "executing",
      })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(fetch).toHaveBeenNthCalledWith(2, "s1", { fromEntryId: "older" }, undefined)
    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toEqual([
        "older",
        "recent",
        "latest",
      ]),
    )
  })

  it("窗口首条已经不在分支上（404）时回落最新一页", async () => {
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("older", 1), turn("recent", 9)]))
      .mockRejectedValueOnce(Object.assign(new Error("entry not found"), { status: 404 }))
      .mockResolvedValueOnce(projectedPage([turn("latest", 10)]))
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    expect(fetch).toHaveBeenNthCalledWith(3, "s1", undefined, undefined)
    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["latest"]),
    )
  })

  it("重连不打断在途定位：补数按定位落地后的窗口取窗口", async () => {
    type Page = SessionTurnsPage
    let resolveLocate!: (page: Page) => void
    const targetPage: Page = {
      turns: [turn("target", 2), turn("recent", 9)],
      nextBefore: "target",
      currentMode: "executing",
    }
    const fetch = vi.fn<SessionRuntime["fetchTurnsPage"]>(async (_id, params) => {
      if (params?.fromEntryId === "target") {
        return new Promise<Page>((resolve) => {
          resolveLocate = resolve
        })
      }
      return projectedPage([turn("older", 1), turn("recent", 9)])
    })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    const pending = session.locateEntry("target")
    await vi.waitFor(() => expect(resolveLocate).toBeTypeOf("function"))
    void session._rejoinAfterReconnect()
    resolveLocate(targetPage)

    await expect(pending).resolves.toBe(true)
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["target", "recent"])
  })

  it("排队的对账在真正开始时才取锚点：刚定位过的窗口不会被换回旧的", async () => {
    type Page = SessionTurnsPage
    let resolveLocate!: (page: Page) => void
    const slowLocate = new Promise<Page>((resolve) => {
      resolveLocate = resolve
    })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("older", 1), turn("recent", 9)]))
      .mockReturnValueOnce(slowLocate)
      .mockResolvedValueOnce({
        turns: [turn("target", 2), turn("recent", 9)],
        nextBefore: "target",
        currentMode: "executing",
      })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    const pending = session.locateEntry("target")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    session._handleChatEnd({ status: "completed" })
    resolveLocate({
      turns: [turn("target", 2), turn("recent", 9)],
      nextBefore: "target",
      currentMode: "executing",
    })
    await expect(pending).resolves.toBe(true)

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    expect(fetch).toHaveBeenNthCalledWith(3, "s1", { fromEntryId: "target" }, undefined)
  })

  it("404 回落不覆盖用户刚点的定位", async () => {
    type Page = SessionTurnsPage
    let rejectAnchor!: (error: unknown) => void
    const fetch = vi.fn<SessionRuntime["fetchTurnsPage"]>(async (_id, params) => {
      if (params?.fromEntryId === "gone") {
        return new Promise<Page>((_resolve, reject) => {
          rejectAnchor = reject
        })
      }
      if (params?.fromEntryId === "target") {
        return {
          turns: [turn("target", 2), turn("recent", 9)],
          nextBefore: "target",
          currentMode: "executing",
        }
      }
      return projectedPage([turn("gone", 1), turn("recent", 9)])
    })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()
    const plainFetches = () =>
      fetch.mock.calls.filter(([, params]) => !params?.fromEntryId).length
    expect(plainFetches()).toBe(1)

    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(rejectAnchor).toBeTypeOf("function"))
    const pending = session.locateEntry("target")
    rejectAnchor(Object.assign(new Error("entry not found"), { status: 404 }))
    await expect(pending).resolves.toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["target", "recent"])
    expect(plainFetches()).toBe(1)
  })

  it("dispose invalidates an in-flight older page before commit", async () => {
    type Page = SessionTurnsPage
    let resolveOlder!: (page: Page) => void
    const older = new Promise<Page>((resolve) => { resolveOlder = resolve })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce({
        turns: [turn("recent", 3)],
        nextBefore: "cursor-a",
        currentMode: "executing",
      })
      .mockReturnValueOnce(older)
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()
    const beforeCommit = vi.fn()

    const request = session.loadOlderHistory({ beforeCommit })
    session.dispose()
    resolveOlder(projectedPage([turn("stale", 2)]))
    await request

    expect(beforeCommit).not.toHaveBeenCalled()
    expect(session.getState().turns.map(({ turn_id }) => turn_id)).toEqual(["recent"])
    expect(session.getState().loadingOlder).toBe(false)
  })

  it("dispose cancels a sentinel deferred behind repair", async () => {
    type Page = SessionTurnsPage
    let resolveRepair!: (page: Page) => void
    const repair = new Promise<Page>((resolve) => { resolveRepair = resolve })
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce({
        turns: [turn("recent", 3)],
        nextBefore: "cursor-a",
        currentMode: "executing",
      })
      .mockReturnValueOnce(repair)
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const carriedSentinel = session.loadOlderHistory()
    session.dispose()
    resolveRepair({
      turns: [turn("stale-repair", 4)],
      nextBefore: "cursor-b",
      currentMode: "executing",
    })
    await carriedSentinel

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(session.getState().turns.map(({ turn_id }) => turn_id)).toEqual(["recent"])
  })

  it("terminal repair replaces loaded pages while preserving in-flight live turns", async () => {
    let resolveRepair!: (page: {
      turns: TurnProjection[]
      nextBefore: string | null
      currentMode: "executing"
    }) => void
    let calls = 0
    const fetch = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return { turns: [turn("old", 1)], nextBefore: null, currentMode: "executing" as const }
      }
      return new Promise<{
        turns: TurnProjection[]
        nextBefore: string | null
        currentMode: "executing"
      }>((resolve) => { resolveRepair = resolve })
    })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    session._handleTurnEnd(turn("live", 3, "live result"))
    resolveRepair({ turns: [turn("recent", 2)], nextBefore: null, currentMode: "executing" })

    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["recent", "live"]),
    )
  })

  it("preserves an optimistic user turn created after a repair snapshot starts", async () => {
    let resolveRepair!: (page: ReturnType<typeof projectedPage>) => void
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("old", 1)]))
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof projectedPage>>((resolve) => {
            resolveRepair = resolve
          }),
      )
    const dependencies = runtime(fetch)
    let finishSend!: (ack: Record<string, unknown>) => void
    dependencies.emitWithAck = vi.fn(async (event) => {
      if (event === "chat:append") return new Promise<Record<string, unknown>>(resolve => { finishSend = resolve })
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const sending = session.send("next question")
    await vi.waitFor(() => expect(finishSend).toBeTypeOf("function"))
    const optimisticId = session.getState().turns.at(-1)?.turn_id
    expect(optimisticId).toMatch(/^local-user-/)

    resolveRepair(projectedPage([turn("old", 1)]))
    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toContain(optimisticId),
    )
    finishSend({ status: "ok", delivery: { status: "accepted", item_id: "one" } })
    await expect(sending).resolves.toMatchObject({ status: "accepted" })
  })

  it("preserves a pending optimistic turn when repair starts after the local write", async () => {
    let resolveRepair!: (page: ReturnType<typeof projectedPage>) => void
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("old", 1)]))
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof projectedPage>>((resolve) => {
            resolveRepair = resolve
          }),
      )
    const dependencies = runtime(fetch)
    let finishSend!: (ack: Record<string, unknown>) => void
    dependencies.emitWithAck = vi.fn(async (event) => {
      if (event === "chat:append") return new Promise<Record<string, unknown>>(resolve => { finishSend = resolve })
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    const sending = session.send("next question")
    await vi.waitFor(() => expect(finishSend).toBeTypeOf("function"))
    const optimisticId = session.getState().turns.at(-1)?.turn_id
    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    resolveRepair(projectedPage([turn("old", 1)]))

    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toContain(optimisticId),
    )
    finishSend({ status: "ok", delivery: { status: "accepted", item_id: "one" } })
    await expect(sending).resolves.toMatchObject({ status: "accepted" })
  })

  it("atomically replaces a pending optimistic turn when repair contains its real user turn", async () => {
    let resolveRepair!: (page: ReturnType<typeof projectedPage>) => void
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce(projectedPage([turn("old", 1)]))
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof projectedPage>>((resolve) => {
            resolveRepair = resolve
          }),
      )
    const dependencies = runtime(fetch)
    let finishSend!: (ack: Record<string, unknown>) => void
    dependencies.emitWithAck = vi.fn(async (event) => {
      if (event === "chat:append") return new Promise<Record<string, unknown>>(resolve => { finishSend = resolve })
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    session._handleChatEnd({ status: "completed" })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    const sending = session.send("next question")
    await vi.waitFor(() => expect(finishSend).toBeTypeOf("function"))
    const optimisticId = session.getState().turns.at(-1)?.turn_id
    const realUser = makeTurn({
      turn_id: "real-user",
      role: "user",
      sequence: 2,
      blocks: [textBlock("next question")],
      client_request_id: optimisticId?.slice("local-user-".length),
    })
    resolveRepair(projectedPage([turn("old", 1), realUser]))

    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toEqual([
        "old",
        "real-user",
      ]),
    )
    expect(session.getState().turns[1]?.client_render_id).toBe(optimisticId)
    const internals = session as unknown as {
      pendingOptimisticTurnIds: Set<string>
      liveRevisions: Map<string, number>
    }
    expect(internals.pendingOptimisticTurnIds.has(optimisticId!)).toBe(false)
    expect(internals.liveRevisions.has(optimisticId!)).toBe(false)
    finishSend({ status: "ok", delivery: { status: "accepted", item_id: "one" } })
    await expect(sending).resolves.toMatchObject({ status: "accepted" })
  })

  it("repairs the latest window when an older anchor is invalid", async () => {
    const fetch = vi
      .fn<SessionRuntime["fetchTurnsPage"]>()
      .mockResolvedValueOnce({
        turns: [turn("recent", 2)],
        nextBefore: "recent",
        currentMode: "executing",
      })
      .mockRejectedValueOnce(Object.assign(new Error("cursor invalid"), { status: 409 }))
      .mockResolvedValueOnce({
        turns: [turn("rewound", 1)],
        nextBefore: null,
        currentMode: "planning",
      })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    await session.loadOlderHistory()

    expect(fetch).toHaveBeenCalledTimes(3)
    expect(session.getState().turns.map((item) => item.turn_id)).toEqual(["rewound"])
    expect(session.getState().mode).toBe("planning")
    expect(session.hasOlderHistory).toBe(false)
  })

  it.each([
    ["history-first", true],
    ["live-first", true],
    ["history-first", false],
    ["live-first", false],
  ] as const)(
    "deduplicates canonical command delivery when %s wins (tool call id: %s)",
    async (order, withToolCallId) => {
      const restored = historicalCommands(withToolCallId)
      let resolveCommands!: (commands: typeof restored) => void
      const fetchCommands = vi.fn(
        () => new Promise<typeof restored>((resolve) => {
          resolveCommands = resolve
        }),
      )
      const dependencies = runtime(async () => projectedPage([]))
      dependencies.fetchCommands = fetchCommands
      const session = new AgentSession("s1", dependencies, "connected")
      const received: string[] = []
      session.on("command", ({ action }) => received.push(action))
      const bootstrap = session._bootstrap()
      await vi.waitFor(() => expect(fetchCommands).toHaveBeenCalledOnce())

      if (order === "history-first") {
        resolveCommands(restored)
        await vi.waitFor(() => expect(received).toHaveLength(2))
        await bootstrap
        session._handleTurnEvents(commandEvents(withToolCallId))
      } else {
        await bootstrap
        session._handleTurnEvents(commandEvents(withToolCallId))
        expect(received).toHaveLength(0)
        resolveCommands(restored)
      }

      await vi.waitFor(() => expect(received).toHaveLength(2))
    },
  )

  it("delivers the command snapshot before live commands received during bootstrap repair", async () => {
    let resolveCommands!: (commands: ReturnType<typeof historicalCommands>) => void
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi.fn(
      () =>
        new Promise<ReturnType<typeof historicalCommands>>((resolve) => {
          resolveCommands = resolve
        }),
    )
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    session.on("command", ({ action }) => received.push(action))

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    session._handleTurnEvents([
      {
        type: "loop:tool_bridge",
        payload: {
          delivery_id: "live-command",
          bridge: { action: "live", payload: null },
        },
      },
    ])
    expect(received).toEqual([])

    resolveCommands([
      {
        deliveryId: "historical-command",
        toolCallId: undefined,
        action: "historical",
        payload: { id: 1 },
      },
    ])
    await vi.waitFor(() => expect(received).toEqual(["historical", "live"]))
  })

  it("installs the command barrier before subscription replay arrives", async () => {
    let resolveCommands!: (commands: ReturnType<typeof historicalCommands>) => void
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi.fn(
      () =>
        new Promise<ReturnType<typeof historicalCommands>>((resolve) => {
          resolveCommands = resolve
        }),
    )
    dependencies.emitWithAck = vi.fn(async () => {
      session._handleTurnEvents([
        {
          type: "loop:tool_bridge",
          payload: {
            delivery_id: "replayed-command",
            bridge: { action: "replayed", payload: null },
          },
        },
      ])
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    session.on("command", ({ action }) => received.push(action))

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    expect(received).toEqual([])
    resolveCommands([
      {
        deliveryId: "historical-command",
        toolCallId: undefined,
        action: "historical",
        payload: { id: 1 },
      },
    ])

    await vi.waitFor(() => expect(received).toEqual(["historical", "replayed"]))
  })

  it.each([
    ["old BA 404", new BladeApiError(new Response(null, { status: 404 }))],
    ["network failure", new TypeError("Failed to fetch")],
  ])("backs off on %s and preserves buffered order", async (_scenario, error) => {
    vi.useFakeTimers()
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce([
        {
          deliveryId: "historical-command",
          action: "historical",
          payload: null,
        },
      ])
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    session.on("command", ({ action }) => received.push(action))

    try {
      await session._bootstrap()
      await Promise.resolve()
      expect(dependencies.fetchCommands).toHaveBeenCalledOnce()
      session._handleTurnEvents([
        {
          type: "loop:tool_bridge",
          payload: {
            delivery_id: "live-command",
            bridge: { action: "live", payload: null },
          },
        },
      ])
      expect(received).toEqual([])

      await vi.advanceTimersByTimeAsync(999)
      expect(dependencies.fetchCommands).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2)
      expect(received).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(dependencies.fetchCommands).toHaveBeenCalledTimes(3)
      expect(received).toEqual(["historical", "live"])
    } finally {
      session.dispose()
      vi.useRealTimers()
    }
  })

  it("repairs missed commands from the authoritative log after reconnect", async () => {
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          deliveryId: "missed-command",
          action: "reconnected",
          payload: null,
        },
      ])
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    session.on("command", ({ action }) => received.push(action))

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    await session._rejoinAfterReconnect()

    await vi.waitFor(() => expect(received).toEqual(["reconnected"]))
    expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2)
  })

  it("restores commands and releases the barrier after reconnect subscribe fails", async () => {
    let resolveReconnectCommands!: (commands: HistoricalCommand[]) => void
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise<HistoricalCommand[]>((resolve) => {
            resolveReconnectCommands = resolve
          }),
      )
    dependencies.emitWithAck = vi
      .fn<SessionRuntime["emitWithAck"]>()
      .mockResolvedValueOnce({ ok: true, is_running: false })
      .mockRejectedValueOnce(new Error("subscribe failed"))
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    session.on("command", ({ action }) => received.push(action))

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    await session._rejoinAfterReconnect()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2))
    session._handleTurnEvents([
      {
        type: "loop:tool_bridge",
        payload: {
          delivery_id: "live-command",
          bridge: { action: "live", payload: null },
        },
      },
    ])
    expect(received).toEqual([])

    resolveReconnectCommands([
      { deliveryId: "historical-command", action: "historical", payload: null },
    ])
    await vi.waitFor(() => expect(received).toEqual(["historical", "live"]))
  })

  it.each(["late success", "abort rejection"] as const)(
    "starts reconnect recovery without waiting for the aborted request (%s)",
    async (outcome) => {
      vi.useFakeTimers()
      const old = deferredCommands()
      const current = deferredCommands()
      const dependencies = runtime(async () => projectedPage([]))
      const fetchCommands = vi.fn<SessionRuntime["fetchCommands"]>()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise)
      dependencies.fetchCommands = fetchCommands
      const session = new AgentSession("s1", dependencies, "connected")
      const received: string[] = []
      session.on("command", ({ action }) => received.push(action))

      try {
        await session._bootstrap()
        const oldSignal = fetchCommands.mock.calls[0]![1]
        const reconnect = session._rejoinAfterReconnect()
        expect(oldSignal.aborted).toBe(true)
        await reconnect
        expect(fetchCommands).toHaveBeenCalledTimes(2)
        expect(fetchCommands.mock.calls[1]![1].aborted).toBe(false)

        session._handleTurnEvents([{
          type: "loop:tool_bridge",
          payload: { delivery_id: "live", bridge: { action: "live", payload: null } },
        }])
        if (outcome === "late success") {
          old.resolve(historicalCommands())
        } else {
          old.reject(oldSignal.reason)
        }
        await vi.advanceTimersByTimeAsync(30_000)
        expect(fetchCommands).toHaveBeenCalledTimes(2)
        expect(received).toEqual([])

        current.resolve([{ deliveryId: "current", action: "current", payload: null }])
        await current.promise
        expect(received).toEqual(["current", "live"])
      } finally {
        session.dispose()
        vi.useRealTimers()
      }
    },
  )

  it("aborts the active recovery and ignores a late response on dispose", async () => {
    const old = deferredCommands()
    const dependencies = runtime(async () => projectedPage([]))
    const fetchCommands = vi.fn<SessionRuntime["fetchCommands"]>().mockReturnValue(old.promise)
    dependencies.fetchCommands = fetchCommands
    const session = new AgentSession("s1", dependencies, "connected")
    const handler = vi.fn()
    session.onCommand("map.add", handler)

    await session._bootstrap()
    const signal = fetchCommands.mock.calls[0]![1]
    session.dispose()
    expect(signal.aborted).toBe(true)
    old.resolve(historicalCommands())
    await old.promise
    expect(fetchCommands).toHaveBeenCalledOnce()
    expect(handler).not.toHaveBeenCalled()
  })

  it.each(["reconnect", "dispose"] as const)("stops historical delivery when a command handler calls %s", async (action) => {
    const dependencies = runtime(async () => projectedPage([]))
    const commands = historicalCommands()
    const recovered = deferredCommands()
    const fetchCommands = vi.fn<SessionRuntime["fetchCommands"]>()
      .mockResolvedValueOnce(commands)
      .mockReturnValueOnce(recovered.promise)
    dependencies.fetchCommands = fetchCommands
    const session = new AgentSession("s1", dependencies, "connected")
    let reconnect: Promise<void> | undefined
    const handler = vi.fn(() => {
      if (handler.mock.calls.length !== 1) return
      if (action === "dispose") session.dispose()
      else reconnect = session._rejoinAfterReconnect()
    })
    session.onCommand("map.add", handler)

    await session._bootstrap()
    await reconnect
    expect(handler).toHaveBeenCalledOnce()
    expect(fetchCommands.mock.calls[0]![1].aborted).toBe(true)
    if (action === "reconnect") {
      recovered.resolve(commands)
      await recovered.promise
      expect(handler).toHaveBeenCalledTimes(2)
    }
    session.dispose()
  })

  it("moves the unflushed suffix behind a reconnect triggered by a command handler", async () => {
    let resolveBootstrapCommands!: (commands: HistoricalCommand[]) => void
    let resolveReconnectCommands!: (commands: HistoricalCommand[]) => void
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockImplementationOnce(
        () =>
          new Promise<HistoricalCommand[]>((resolve) => {
            resolveBootstrapCommands = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<HistoricalCommand[]>((resolve) => {
            resolveReconnectCommands = resolve
          }),
      )
    const session = new AgentSession("s1", dependencies, "connected")
    const received: string[] = []
    let reconnect: Promise<void> | null = null
    session.on("command", ({ action }) => {
      received.push(action)
      if (action === "live-1") {
        reconnect = session._rejoinAfterReconnect()
        session._handleTurnEvents([{
          type: "loop:tool_bridge",
          payload: { delivery_id: "live-3", bridge: { action: "live-3", payload: null } },
        }])
      }
    })

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    session._handleTurnEvents(
      ["live-1", "live-2"].map((action) => ({
        type: "loop:tool_bridge",
        payload: {
          delivery_id: action,
          bridge: { action, payload: null },
        },
      })),
    )
    resolveBootstrapCommands([])

    await vi.waitFor(() => expect(received).toEqual(["live-1"]))
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2))
    expect(received).not.toContain("live-2")
    resolveReconnectCommands([
      { deliveryId: "recovered", action: "recovered", payload: null },
    ])

    await reconnect
    await vi.waitFor(() => expect(received).toEqual(["live-1", "recovered", "live-2", "live-3"]))
  })
})

function projectedPage(turns: TurnProjection[], options: { nextBefore?: string | null } = {}) {
  return { turns, nextBefore: options.nextBefore ?? null, currentMode: "executing" as const }
}

it("removes a steered temporary reply and settles all messages on the same durable clock", async () => {
  const started = "2026-11-26T01:00:00Z"
  const run = { scope: "chat", loop_id: "root", run_id: "r", status: "incomplete", started_at: started } as const
  const user = { ...turn("input", 1), role: "user", chat_run: run } as const
  const followup = { ...user, turn_id: "followup", sequence: 2 }
  const answer = { ...turn("answer", 3), chat_run: run }
  const terminal = { ...run, status: "completed", duration_ms: 8000 } as const
  const historical = [user, followup, answer].map(turn => ({ ...turn, chat_run: terminal }))
  const live = new AgentSession("s", runtime(async () => projectedPage([])), "connected")
  const cold = new AgentSession("s", runtime(async () => projectedPage(historical)), "connected")
  await live._bootstrap()
  await cold._bootstrap()
  const record = (log_seq: number, kind: string, events: RawEvent[]): RawEvent => ({
    type: "log:record", log_seq, payload: { kind, events },
  })
  const snapshot = (turn: TurnProjection) => ({ type: "turn:snapshot", payload: { turn } })
  live._handleTurnEvents([record(1, "message", [snapshot(user)])])
  live._handleTurnEvents([
    { type: "loop:turn", payload: { turn_id: "replaced", chat_run_id: "r", run_started_at: started } },
    { type: "llm:thinking:delta", payload: { content: "旧思路" } },
  ])
  expect(live.getState().messages.at(-1)?.reasoning).toBe("旧思路")
  live._handleTurnEvents([
    { type: "llm:stream:reset", payload: {} },
    record(2, "step_end", [{ type: "turn:discard", payload: { turn_id: "replaced" } }]),
    record(3, "message", [snapshot(followup)]),
    { type: "loop:turn", payload: { turn_id: "answer", chat_run_id: "r", run_started_at: started } },
    { type: "llm:content:delta", payload: { content: "新答复" } },
    record(4, "message", [snapshot(answer)]),
    record(5, "run_end", [{ type: "chat:end", payload: { status: "completed", chat_run_id: "r", chat_run: terminal } }]),
  ])
  expect(live.getState().status).toBe("completed")
  expect(live.getState().turns).toEqual(cold.getState().turns)
  expect(live.getState().messages).toEqual(cold.getState().messages)
  live.dispose()
  cold.dispose()
})
