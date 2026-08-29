import { describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../src/schemas/projection"
import type { HistoricalCommand, SessionTurnsPage } from "../src/resources/sessions"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"
import { prependOlder, replaceWindow } from "../src/session/history-page"
import { makeTurn, textBlock } from "./factories"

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

function runtime(
  fetchTurnsPage: SessionRuntime["fetchTurnsPage"],
): SessionRuntime {
  return {
    emitEvent: vi.fn(),
    emitWithAck: vi.fn(async () => ({ ok: true, is_running: false })),
    ensureConnected: vi.fn(),
    fetchTurnsPage,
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
  it("loads recent first and prepends older exactly once", async () => {
    const fetch = vi.fn(async (_sessionId: string, before?: string) =>
      before === "t3"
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
    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))
    resolveRepair({
      turns: [turn("repaired", 4)],
      nextBefore: "cursor-b",
      currentMode: "executing",
    })
    await vi.waitFor(() => expect(session.getState().nextBefore).toBe("cursor-b"))

    const repairedRequest = session.loadOlderHistory()
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenNthCalledWith(4, "s1", "cursor-b"),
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

    session._handleChatEnd("completed")
    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    resolveFirstRepair({
      turns: [turn("repaired", 4)],
      nextBefore: "cursor-b",
      currentMode: "executing",
    })
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3))

    const carriedSentinel = session.loadOlderHistory()
    rejectFinalRepair(new Error("temporary repair failure"))
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenNthCalledWith(4, "s1", "cursor-b"),
    )
    await carriedSentinel

    expect(session.getState().turns.map(({ turn_id }) => turn_id)).toEqual([
      "older",
      "repaired",
    ])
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

    session._handleChatEnd("completed")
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

    session._handleChatEnd("completed")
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
    dependencies.emitWithAck = vi.fn(async (event) => {
      if (event === "chat:send") return { status: "accepted" }
      if (event === "chat:stop") return { status: "stopped" }
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await expect(session.send("next question")).resolves.toBe(true)
    const optimisticId = session.getState().turns.at(-1)?.turn_id
    expect(optimisticId).toMatch(/^local-user-/)

    resolveRepair(projectedPage([turn("old", 1)]))
    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toContain(optimisticId),
    )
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
    dependencies.emitWithAck = vi.fn(async (event) => {
      if (event === "chat:send") return { status: "accepted" }
      if (event === "chat:stop") return { status: "stopped" }
      return { ok: true, is_running: false }
    })
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    await expect(session.send("next question")).resolves.toBe(true)
    const optimisticId = session.getState().turns.at(-1)?.turn_id
    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    resolveRepair(projectedPage([turn("old", 1)]))

    await vi.waitFor(() =>
      expect(session.getState().turns.map((item) => item.turn_id)).toContain(optimisticId),
    )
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
    dependencies.emitWithAck = vi.fn(async (event) =>
      event === "chat:send"
        ? { status: "accepted" }
        : { ok: true, is_running: false },
    )
    const session = new AgentSession("s1", dependencies, "connected")
    await session._bootstrap()

    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await expect(session.send("next question")).resolves.toBe(true)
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
  })

  it("ignores a stale patch for live freshness so terminal history can still win", async () => {
    let resolveRepair!: (page: ReturnType<typeof projectedPage>) => void
    let calls = 0
    const fetch = vi.fn(async () => {
      calls += 1
      if (calls === 1) return projectedPage([turn("same", 5, "streaming snapshot")])
      return new Promise<ReturnType<typeof projectedPage>>((resolve) => {
        resolveRepair = resolve
      })
    })
    const session = new AgentSession("s1", runtime(fetch), "connected")
    await session._bootstrap()

    session._handleChatEnd("completed")
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    session._handleTurnPatch({
      sequence: 4,
      turn_id: "same",
      loop_id: "root",
      patch_type: "sync",
      data: { turn: turn("same", 4, "stale patch") },
    })
    ;(session as unknown as { flushPatches(): void }).flushPatches()
    resolveRepair(projectedPage([turn("same", 5, "completed history")]))

    await vi.waitFor(() =>
      expect(session.getState().messages[0]?.content).toBe("completed history"),
    )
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

  it("retries failed command history without reconnect and preserves buffered order", async () => {
    vi.useFakeTimers()
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockRejectedValueOnce(new Error("temporary command log failure"))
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

      await vi.advanceTimersByTimeAsync(1_000)
      expect(dependencies.fetchCommands).toHaveBeenCalledTimes(2)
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

  it("does not start a queued command restore after dispose", async () => {
    let resolveBootstrapCommands!: (commands: HistoricalCommand[]) => void
    const dependencies = runtime(async () => projectedPage([]))
    dependencies.fetchCommands = vi
      .fn<SessionRuntime["fetchCommands"]>()
      .mockImplementationOnce(
        () =>
          new Promise<HistoricalCommand[]>((resolve) => {
            resolveBootstrapCommands = resolve
          }),
      )
      .mockResolvedValueOnce([])
    const session = new AgentSession("s1", dependencies, "connected")

    await session._bootstrap()
    await vi.waitFor(() => expect(dependencies.fetchCommands).toHaveBeenCalledOnce())
    await session._rejoinAfterReconnect()
    session.dispose()
    resolveBootstrapCommands([])
    await Promise.resolve()
    await Promise.resolve()

    expect(dependencies.fetchCommands).toHaveBeenCalledOnce()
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
      if (action === "live-1") reconnect = session._rejoinAfterReconnect()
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
      { deliveryId: "live-1", action: "live-1", payload: null },
      { deliveryId: "live-2", action: "live-2", payload: null },
    ])

    await reconnect
    await vi.waitFor(() => expect(received).toEqual(["live-1", "live-2"]))
  })
})

function projectedPage(turns: TurnProjection[]) {
  return { turns, nextBefore: null, currentMode: "executing" as const }
}
