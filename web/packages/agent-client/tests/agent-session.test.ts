import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import type { TurnProjection } from "../src/schemas/projection"
import type { ReplaySpeed, ReplayState } from "../src/schemas/session"
import { AgentSession } from "../src/session/agent-session"
import type { AgentSessionEvents } from "../src/session/events"
import { SessionHub } from "../src/session/hub"
import { ClientProjectionBuilder, type RawEvent } from "../src/shared/projection"
import { makePatch, makeToolCall, makeTurn, textBlock } from "./factories"
import runnerStream from "../../../../ba/internal/runner/testdata/stream_presentation.json"

type AnyHandler = (...args: unknown[]) => void

function projectedPage(turns: TurnProjection[]): {
  turns: TurnProjection[]
  nextBefore: string | null
  currentMode: "executing"
} {
  return { turns, nextBefore: null, currentMode: "executing" as const }
}

class FakeSocket {
  connected = false
  active = false
  emitted: Array<{ event: string; data: unknown }> = []
  ackResponses: Record<string, Record<string, unknown>> = {
    "session:subscribe": { ok: true, is_running: false },
    "chat:send": { status: "accepted" },
    "chat:stop": { status: "idle" },
    "chat:compact": { status: "accepted", run_id: "manual-run-1" },
  }
  ackErrors: Record<string, Error | undefined> = {}
  beforeAck: ((event: string, data: unknown) => void) | null = null
  deferAcks = false
  private pendingAcks: Array<() => void> = []

  private handlers = new Map<string, Set<AnyHandler>>()
  readonly io = {
    handlers: new Map<string, Set<AnyHandler>>(),
    on: (event: string, fn: AnyHandler) => {
      let set = this.io.handlers.get(event)
      if (!set) {
        set = new Set()
        this.io.handlers.set(event, set)
      }
      set.add(fn)
    },
  }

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
      emit: (
        event: string,
        data: unknown,
        cb: (err: Error | null, response?: Record<string, unknown>) => void,
      ) => {
        this.emitted.push({ event, data })
        this.beforeAck?.(event, data)
        const response = this.ackResponses[event] ?? {}
        const respond = () => queueMicrotask(() => cb(this.ackErrors[event] ?? null, response))
        if (this.deferAcks) this.pendingAcks.push(respond)
        else respond()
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

  flushNextAck(): void {
    this.pendingAcks.shift()?.()
  }
}

function makeClient(
  socket: FakeSocket,
  turnsBySession: Record<string, TurnProjection[]> = {},
  replayStateBySession: Record<string, ReplayState | null> = {},
  viewerRoleBySession: Record<string, "owner" | "viewer"> = {},
): BladeClient {
  return {
    options: { baseUrl: "http://test.local" },
    requestCommand: BladeClient.prototype.requestCommand,
    socket: () => socket,
    sessions: {
      getSessionTurnsPage: vi.fn(async (sessionId: string) =>
        projectedPage(turnsBySession[sessionId] ?? [])),
      getSessionTurnCommands: vi.fn(async (sessionId: string) =>
        (turnsBySession[sessionId] ?? []).flatMap((turn) =>
          turn.blocks.flatMap((block, index) => {
            if (
              block.type !== "tool_bridge" ||
              typeof block.content !== "object" ||
              block.content === null ||
              !("action" in block.content)
            ) return []
            const content = block.content as { action: string; payload?: unknown }
            return [{
              deliveryId: `${turn.turn_id}:${index}`,
              toolCallId: block.tool_call_id ?? undefined,
              action: content.action,
              payload: content.payload,
            }]
          }),
        )),
      getSession: vi.fn(async (sessionId: string) => ({
        replay_state: replayStateBySession[sessionId] ?? null,
        viewer_role: viewerRoleBySession[sessionId],
      })),
      updateReplaySession: vi.fn(
        async (
          sessionId: string,
          payload: { speed?: ReplaySpeed; status?: "autonomous" },
        ) => {
          const current = replayStateBySession[sessionId] ?? {}
          const next: ReplayState = {
            ...current,
            ...(payload.speed ? { speed: payload.speed } : {}),
            ...(payload.status ? { status: payload.status } : {}),
          }
          replayStateBySession[sessionId] = next
          return { replay_state: next }
        },
      ),
      listDir: vi.fn(async () => [{ name: "简历.md", path: "输出/简历.md", is_dir: false }]),
      countFiles: vi.fn(async () => 1),
      downloadFile: vi.fn(async () => undefined),
      attachAppCli: vi.fn(async (_sessionId, definition) => ({
        command: definition.command,
        runtime: definition.runtime,
        digest: "sha256-test",
      })),
    },
  } as unknown as BladeClient
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("AgentSession + SessionHub", () => {
  it("在共享事件入口立即确认 turn:events 已到达客户端", async () => {
    const socket = new FakeSocket()
    await new SessionHub(makeClient(socket)).connect("s1")
    const acknowledge = vi.fn()

    socket.fire(
      "turn:events",
      {
        session_id: "s1",
        events: [
          { type: "loop:turn", payload: { loop_name: "root", turn_id: "turn-1" } },
        ],
      },
      acknowledge,
    )

    expect(acknowledge).toHaveBeenCalledOnce()
  })

  it("会话实例提供常用工作区短方法", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-files")

    await expect(session.listDir("输出")).resolves.toEqual([
      { name: "简历.md", path: "输出/简历.md", is_dir: false },
    ])
    await expect(session.countFiles()).resolves.toBe(1)
    await session.downloadFile("输出/简历.md", "简历.md")

    expect(client.sessions.listDir).toHaveBeenCalledWith("s-files", "输出")
    expect(client.sessions.countFiles).toHaveBeenCalledWith("s-files", "")
    expect(client.sessions.downloadFile).toHaveBeenCalledWith(
      "s-files",
      "输出/简历.md",
      "简历.md",
    )
  })

  it("首个会话创建前手动重连也能收到 connect 并保持正确状态", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))

    hub.reconnect()

    expect(hub.getConnection()).toBe("connected")
    const session = await hub.connect("s1")
    expect(session.getState().connection).toBe("connected")
  })

  it("fromTurns 从静态历史构造可直接渲染的完成态会话", () => {
    const session = AgentSession.fromTurns("shared", [
      makeTurn({ turn_id: "shared-turn", blocks: [textBlock("分享内容")] }),
    ])

    expect(session.getState()).toMatchObject({
      sessionId: "shared",
      connection: "connected",
      status: "completed",
    })
    expect(session.getState().messages.map((message) => message.content)).toEqual(["分享内容"])
  })

  it("connect 完成历史加载 + 订阅，turn 事件驱动 messages 更新", async () => {
    const socket = new FakeSocket()
    const history = [makeTurn({ turn_id: "h1", sequence: 1, blocks: [textBlock("历史消息")] })]
    const client = makeClient(socket, { s1: history })
    const hub = new SessionHub(client)

    const session = await hub.connect("s1")
    expect(session.getState().connection).toBe("connected")
    expect(session.getState().messages.map((m) => m.content)).toEqual(["历史消息"])
    expect(
      socket.emittedEvents("session:subscribe").some((e) => {
        return (e.data as { session_id?: string }).session_id === "s1"
      }),
    ).toBe(true)

    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "a1", sequence: 2, status: "streaming", blocks: [textBlock("你")] }),
      session_id: "s1",
    })
    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().messages.at(-1)?.content).toBe("你")

    socket.fire("turn:patch", {
      ...makePatch(
        makeTurn({ turn_id: "a1", status: "streaming", blocks: [textBlock("你好，世")] }),
        3,
      ),
      session_id: "s1",
    })
    expect(session.getState().messages.at(-1)?.content).toBe("你")
    await sleep(60)
    expect(session.getState().messages.at(-1)?.content).toBe("你好，世")

    socket.fire("turn:end", {
      ...makeTurn({
        turn_id: "a1",
        sequence: 2,
        status: "completed",
        blocks: [textBlock("你好，世界")],
      }),
      session_id: "s1",
    })
    expect(session.getState().messages.at(-1)).toMatchObject({
      content: "你好，世界",
      status: "completed",
    })
  })

  it("回复在历史加载后、加入房间前结束时，通过 resume 终态补齐历史", async () => {
    const socket = new FakeSocket()
    let history = [makeTurn({ turn_id: "h1", sequence: 1, blocks: [textBlock("回复了一半")] })]
    const getSessionTurns = vi.fn(async () => projectedPage(history))
    const client = {
      options: { baseUrl: "http://test.local" },
      requestCommand: BladeClient.prototype.requestCommand,
      socket: () => socket,
      sessions: { getSessionTurnsPage: getSessionTurns },
    } as unknown as BladeClient

    socket.beforeAck = (event, data) => {
      if (event !== "session:subscribe") return
      expect(data).toMatchObject({ session_id: "s1", resume: true })
      history = [makeTurn({ turn_id: "h1", sequence: 2, blocks: [textBlock("完整回复")] })]
      socket.fire("chat:end", { session_id: "s1", status: "completed" })
    }

    const session = await new SessionHub(client).connect("s1")
    await vi.waitFor(() => expect(getSessionTurns).toHaveBeenCalledTimes(2))

    expect(session.getState().messages.map((message) => message.content)).toEqual(["完整回复"])
  })

  it("断线期间远端已完成的新消息会在重连后从权威历史补齐", async () => {
    const socket = new FakeSocket()
    let history = [makeTurn({ turn_id: "h1", sequence: 1, blocks: [textBlock("旧消息")] })]
    const getSessionTurns = vi.fn(async () => projectedPage(history))
    const client = {
      options: { baseUrl: "http://test.local" },
      requestCommand: BladeClient.prototype.requestCommand,
      socket: () => socket,
      sessions: { getSessionTurnsPage: getSessionTurns },
    } as unknown as BladeClient
    const session = await new SessionHub(client).connect("s1")
    const callsBeforeReconnect = getSessionTurns.mock.calls.length

    history = [
      ...history,
      makeTurn({ turn_id: "h2", sequence: 2, blocks: [textBlock("断线期间的新消息")] }),
    ]
    socket.fire("disconnect")
    socket.fire("connect")

    await vi.waitFor(() => {
      expect(getSessionTurns.mock.calls.length).toBeGreaterThan(callsBeforeReconnect)
      expect(session.getState().messages.map((message) => message.content)).toContain(
        "断线期间的新消息",
      )
    })
  })

  it("重连历史补数不派发 toolResult，后续实时工具结果才派发", async () => {
    const socket = new FakeSocket()
    const planArguments = (step: string) =>
      JSON.stringify({ plan: [{ step, status: "in_progress" }] })
    const planTurn = (id: string, sequence: number, step: string) =>
      makeTurn({
        turn_id: id,
        sequence,
        tool_calls: [
          {
            id: `${id}-plan`,
            tool_name: "update_plan",
            display_name: "更新任务进度",
            arguments: planArguments(step),
            result: "Plan updated",
            status: "done",
          },
        ],
      })
    let history: TurnProjection[] = []
    const client = {
      options: { baseUrl: "http://test.local" },
      requestCommand: BladeClient.prototype.requestCommand,
      socket: () => socket,
      sessions: {
        getSessionTurnsPage: vi.fn(async () => projectedPage(history)),
        getSession: vi.fn(async () => ({ replay_state: null })),
      },
    } as unknown as BladeClient
    const session = await new SessionHub(client).connect("s1")
    const results: string[] = []
    session.on("toolResult", ({ toolCall }) => results.push(toolCall.id))

    history = [planTurn("missed", 1, "断线期间完成")]
    socket.ackResponses["session:subscribe"] = { ok: true, is_running: true }
    socket.fire("disconnect")
    socket.fire("connect")

    await vi.waitFor(() =>
      expect(session.getState().messages.at(-1)?.tool_calls?.[0]?.id).toBe("missed-plan"),
    )
    expect(session.getState().isStreaming).toBe(true)
    expect(results).toEqual([])

    socket.fire("turn:end", {
      ...planTurn("live", 2, "重连后的实时更新"),
      session_id: "s1",
    })
    expect(results).toEqual(["live-plan"])
  })

  it("重连加入房间后的 REST 结果不会吞掉在途的实时 toolResult", async () => {
    const socket = new FakeSocket()
    const planTurn = makeTurn({
      turn_id: "live-during-reconnect",
      sequence: 1,
      tool_calls: [
        {
          id: "live-during-reconnect-plan",
          tool_name: "update_plan",
          display_name: "更新任务进度",
          arguments: JSON.stringify({
            plan: [{ step: "重连期间的实时更新", status: "in_progress" }],
          }),
          result: "Plan updated",
          status: "done",
        },
      ],
    })
    let resolveReconnectHistory!: (turns: TurnProjection[]) => void
    let reconnecting = false
    const getSessionTurns = vi.fn(async () => {
      if (!reconnecting) return projectedPage([])
      return new Promise<ReturnType<typeof projectedPage>>((resolve) => {
        resolveReconnectHistory = (turns) => resolve(projectedPage(turns))
      })
    })
    const client = {
      options: { baseUrl: "http://test.local" },
      requestCommand: BladeClient.prototype.requestCommand,
      socket: () => socket,
      sessions: {
        getSessionTurnsPage: getSessionTurns,
        getSession: vi.fn(async () => ({ replay_state: null })),
      },
    } as unknown as BladeClient
    const session = await new SessionHub(client).connect("s1")
    const results: Array<{ id: string; source: string }> = []
    session.on("toolResult", ({ toolCall, source }) => {
      results.push({ id: toolCall.id, source })
    })

    reconnecting = true
    socket.fire("disconnect")
    socket.fire("connect")
    await vi.waitFor(() => expect(getSessionTurns).toHaveBeenCalledTimes(2))
    resolveReconnectHistory([planTurn])
    await vi.waitFor(() =>
      expect(session.getState().messages.at(-1)?.tool_calls?.[0]?.id).toBe(
        "live-during-reconnect-plan",
      ),
    )
    expect(results).toEqual([])

    socket.fire("turn:end", { ...planTurn, session_id: "s1" })
    expect(results).toEqual([
      { id: "live-during-reconnect-plan", source: "live" },
    ])
  })

  it("区分首次订阅与重连回放，重连后的实时结果仍标记为 live", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const rawPlanEvents = (id: string) => [
      { type: "loop:turn", payload: { loop_name: "root", turn_id: `${id}-turn` } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id,
          function: { name: "update_plan", arguments: '{"plan":[]}' },
        },
      },
      {
        type: "tool:result:done",
        payload: { loop_name: "root", tool_call_id: id, content: "Plan updated" },
      },
    ]
    socket.beforeAck = (event) => {
      if (event !== "session:subscribe") return
      socket.fire("turn:events", {
        session_id: "s1",
        events: rawPlanEvents("bootstrap-plan"),
        replayed: true,
      })
    }
    const results: Array<{ id: string; source: string }> = []
    const session = await hub.connect("s1", {
      setup: (connected) => {
        connected.on("toolResult", ({ toolCall, source }) => {
          results.push({ id: toolCall.id, source })
        })
      },
    })

    socket.beforeAck = (event) => {
      if (event !== "session:subscribe") return
      socket.fire("turn:events", {
        session_id: "s1",
        events: rawPlanEvents("reconnect-plan"),
        replayed: true,
      })
    }
    socket.fire("disconnect")
    socket.fire("connect")
    await vi.waitFor(() =>
      expect(results).toContainEqual({ id: "reconnect-plan", source: "reconnect_replay" }),
    )

    socket.fire("turn:events", {
      session_id: "s1",
      events: rawPlanEvents("live-plan"),
    })
    expect(results).toEqual([
      { id: "bootstrap-plan", source: "bootstrap_replay" },
      { id: "reconnect-plan", source: "reconnect_replay" },
      { id: "live-plan", source: "live" },
    ])
    expect(session.getState().messages.at(-1)?.tool_calls?.[0]?.id).toBe("live-plan")
  })

  it("连续重连会串行订阅且各自保持 reconnect replay 来源", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const rawPlanEvents = (id: string) => [
      { type: "loop:turn", payload: { loop_name: "root", turn_id: `${id}-turn` } },
      {
        type: "llm:tool_call:created",
        payload: {
          loop_name: "root",
          id,
          function: { name: "update_plan", arguments: '{"plan":[]}' },
        },
      },
      {
        type: "tool:result:done",
        payload: { loop_name: "root", tool_call_id: id, content: "Plan updated" },
      },
    ]
    const results: Array<{ id: string; source: string }> = []
    session.on("toolResult", ({ toolCall, source }) => {
      results.push({ id: toolCall.id, source })
    })
    const subscriptionsBefore = socket.emittedEvents("session:subscribe").length
    socket.deferAcks = true

    const first = session._rejoinAfterReconnect()
    await vi.waitFor(() =>
      expect(socket.emittedEvents("session:subscribe")).toHaveLength(subscriptionsBefore + 1),
    )
    socket.fire("turn:events", {
      session_id: "s1",
      events: rawPlanEvents("first-reconnect-plan"),
      replayed: true,
    })
    const second = session._rejoinAfterReconnect()
    await Promise.resolve()
    expect(socket.emittedEvents("session:subscribe")).toHaveLength(subscriptionsBefore + 1)

    socket.flushNextAck()
    await vi.waitFor(() =>
      expect(socket.emittedEvents("session:subscribe")).toHaveLength(subscriptionsBefore + 2),
    )
    socket.fire("turn:events", {
      session_id: "s1",
      events: rawPlanEvents("second-reconnect-plan"),
      replayed: true,
    })
    socket.flushNextAck()
    await Promise.all([first, second])

    expect(results).toEqual([
      { id: "first-reconnect-plan", source: "reconnect_replay" },
      { id: "second-reconnect-plan", source: "reconnect_replay" },
    ])
  })

  it("并发连接同一会话时等待同一次 bootstrap，不提前返回半初始化实例", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)

    const first = hub.connect("s1")
    const second = hub.connect("s1")
    const [firstSession, secondSession] = await Promise.all([first, second])

    expect(secondSession).toBe(firstSession)
    expect(client.sessions.getSessionTurnsPage).toHaveBeenCalledTimes(1)
    expect(socket.emittedEvents("session:subscribe")).toHaveLength(1)
  })

  it("在 bootstrap 开始前安装监听，不漏掉订阅应答前的实时工具结果", async () => {
    const socket = new FakeSocket()
    const received: string[] = []
    socket.beforeAck = (event) => {
      if (event !== "session:subscribe") return
      socket.fire("turn:end", {
        ...makeTurn({
          turn_id: "live-turn",
          sequence: 1,
          tool_calls: [
            {
              id: "live-plan",
              tool_name: "update_plan",
              display_name: "更新任务进度",
              arguments: '{"plan":[]}',
              result: "Plan updated",
              status: "done",
            },
          ],
        }),
        session_id: "s1",
      })
    }

    await new SessionHub(makeClient(socket)).connect("s1", {
      setup: (session) => {
        session.on("toolResult", ({ toolCall }) => received.push(toolCall.id))
      },
    })

    expect(received).toEqual(["live-plan"])
  })

  it("REST 历史已包含的工具结果不会被紧随其后的订阅回放重复投递", async () => {
    const socket = new FakeSocket()
    const historicalPlan = makeTurn({
      turn_id: "historical-plan-turn",
      sequence: 1,
      tool_calls: [
        {
          id: "historical-plan",
          tool_name: "update_plan",
          display_name: "更新任务进度",
          arguments: '{"plan":[]}',
          result: "Plan updated",
          status: "done",
        },
      ],
    })
    socket.beforeAck = (event) => {
      if (event !== "session:subscribe") return
      socket.fire("turn:end", { ...historicalPlan, session_id: "s1" })
    }
    const received: string[] = []

    await new SessionHub(makeClient(socket, { s1: [historicalPlan] })).connect("s1", {
      setup: (session) => {
        session.on("toolResult", ({ toolCall }) => received.push(toolCall.id))
      },
    })

    expect(received).toEqual([])
  })

  it("复用 bootstrap 中的会话时，每个持有方都能独立安装监听", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const setups: string[] = []

    const first = hub.connect("s1", { setup: () => setups.push("first") })
    const second = hub.connect("s1", { setup: () => setups.push("second") })
    const [firstSession, secondSession] = await Promise.all([first, second])

    expect(secondSession).toBe(firstSession)
    expect(setups).toEqual(["first", "second"])
  })

  it("复用会话的 setup 失败时只归还本次持有，不释放其它使用方", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const first = await hub.connect("s1")

    await expect(
      hub.connect("s1", {
        setup: () => {
          throw new Error("监听安装失败")
        },
      }),
    ).rejects.toThrow("监听安装失败")

    expect(first.isDisposed).toBe(false)
    expect(hub.peek("s1")).toBe(first)
    expect(socket.emittedEvents("session:unsubscribe")).toHaveLength(0)
  })

  it("连两次同一会话只归还一次时不退订，仍能收到服务端事件", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)

    const first = await hub.connect("s1")
    const second = await hub.connect("s1")
    expect(second).toBe(first)

    first.dispose()

    expect(socket.emittedEvents("session:unsubscribe")).toHaveLength(0)
    expect(second.isDisposed).toBe(false)
    expect(hub.peek("s1")).toBe(second)

    socket.fire("chat:start", { session_id: "s1" })
    expect(second.getState().isStreaming).toBe(true)
    socket.fire("chat:end", { session_id: "s1", status: "completed" })
    expect(second.getState().isStreaming).toBe(false)
  })

  it("最后一方归还时才退订房间", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const first = await hub.connect("s1")
    const second = await hub.connect("s1")

    first.dispose()
    second.dispose()

    expect(socket.emittedEvents("session:unsubscribe")).toHaveLength(1)
    expect(second.isDisposed).toBe(true)
    expect(hub.peek("s1")).toBeUndefined()
  })

  it("bootstrap 失败时驱逐缓存实例，后续 connect 可以重新初始化", async () => {
    const socket = new FakeSocket()
    socket.ackErrors["session:subscribe"] = new Error("订阅超时")
    const client = makeClient(socket)
    const hub = new SessionHub(client)

    await expect(hub.connect("s1")).rejects.toThrow("订阅超时")
    expect(hub.peek("s1")).toBeUndefined()

    socket.ackErrors["session:subscribe"] = undefined
    const retried = await hub.connect("s1")
    expect(retried.isDisposed).toBe(false)
    expect(client.sessions.getSessionTurnsPage).toHaveBeenCalledTimes(2)
  })

  it("首次历史加载失败时保留鉴权错误，不用订阅超时覆盖", async () => {
    const socket = new FakeSocket()
    const authError = Object.assign(new Error("未登录"), { status: 401 })
    const client = makeClient(socket)
    vi.mocked(client.sessions.getSessionTurnsPage).mockRejectedValueOnce(authError)
    const hub = new SessionHub(client)

    await expect(hub.connect("s1")).rejects.toBe(authError)
    expect(hub.peek("s1")).toBeUndefined()
  })

  it("清理身份时销毁全部缓存会话", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const first = await hub.connect("s1")
    const second = await hub.connect("s2")

    hub.disposeAll()

    expect(first.isDisposed).toBe(true)
    expect(second.isDisposed).toBe(true)
    expect(hub.peek("s1")).toBeUndefined()
    expect(hub.peek("s2")).toBeUndefined()
  })

  it("连接回放会话时首帧快照就带上回放状态", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(
      makeClient(socket, {}, { "s-replay": { status: "replay", speed: 5, source_session_id: "s0" } }),
    ).connect("s-replay")

    expect(session.getState().replay).toEqual({
      isReplay: true,
      speed: 5,
      sourceSessionId: "s0",
    })
  })

  it("先进房间再拉回放状态，避免错过这期间别处发出的变更", async () => {
    const socket = new FakeSocket()
    const replayStates = { "s-replay": { status: "replay", speed: 1 } as ReplayState }
    const client = makeClient(socket, {}, replayStates)
    const subscribedBeforeFetch: boolean[] = []
    const original = client.sessions.getSession
    client.sessions.getSession = ((sessionId: string) => {
      subscribedBeforeFetch.push(socket.emittedEvents("session:subscribe").length > 0)
      return original(sessionId)
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需保持调用签名
    }) as any
    socket.beforeAck = (event) => {
      if (event === "session:subscribe") replayStates["s-replay"] = { status: "replay", speed: 5 }
    }

    const session = await new SessionHub(client).connect("s-replay")

    expect(subscribedBeforeFetch.at(-1)).toBe(true)
    expect(session.getState().replay?.speed).toBe(5)
  })

  it("普通会话进入时只取一次详情", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    await new SessionHub(client).connect("s-plain-once")
    expect(client.sessions.getSession).toHaveBeenCalledTimes(1)
  })

  it("普通会话的回放状态为 null", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s-plain")

    expect(session.getState().replay).toBeNull()
  })

  it("分组移动事件保留目录与移出分组的 null，并通知文件刷新", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const updates = vi.fn()
    const files = vi.fn()
    session.on("sessionUpdated", updates)
    session.on("workspaceChanged", files)
    socket.fire("session:updated", { session_id: "s1", chat_group_id: "B", workspace_path: "/root/Groups/B" })
    socket.fire("workspace:files_changed", { session_id: "s1" })
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ chatGroupId: "B", workspacePath: "/root/Groups/B" }))
    expect(files).toHaveBeenCalledOnce()
    socket.fire("session:updated", { session_id: "s1", chat_group_id: null, workspace_path: "/root/智能助手工作空间/s1" })
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ chatGroupId: null, workspacePath: "/root/智能助手工作空间/s1" }))
  })

  it("服务端推送 session:updated 会同步回放状态到快照", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("session:updated", {
      session_id: "s1",
      replay_state: { status: "replay", speed: 2, source_session_id: "s0" },
    })
    expect(session.getState().replay).toEqual({
      isReplay: true,
      speed: 2,
      sourceSessionId: "s0",
    })

    socket.fire("session:updated", {
      session_id: "s1",
      replay_state: { status: "autonomous", speed: 2, source_session_id: "s0" },
    })
    expect(session.getState().replay?.isReplay).toBe(false)
  })

  it("setReplaySpeed / exitReplay 更新快照，非回放会话时不发请求", async () => {
    const socket = new FakeSocket()
    const client = makeClient(
      socket,
      {},
      { "s-replay": { status: "replay", speed: 1, source_session_id: "s0" } },
    )
    const hub = new SessionHub(client)
    const session = await hub.connect("s-replay")

    await session.setReplaySpeed(5)
    expect(client.sessions.updateReplaySession).toHaveBeenCalledWith("s-replay", { speed: 5 })
    expect(session.getState().replay?.speed).toBe(5)

    await session.exitReplay()
    expect(session.getState().replay?.isReplay).toBe(false)

    const plain = await hub.connect("s-plain")
    const callsBefore = (client.sessions.updateReplaySession as ReturnType<typeof vi.fn>).mock.calls
      .length
    await plain.setReplaySpeed(2)
    await plain.exitReplay()
    expect(
      (client.sessions.updateReplaySession as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(callsBefore)
    expect(plain.getState().replay).toBeNull()
  })

  it("回放控制串行执行：连点两个不会互相覆盖，失败也不影响已完成的", async () => {
    const socket = new FakeSocket()
    const client = makeClient(
      socket,
      {},
      { "s-serial": { status: "replay", speed: 1, source_session_id: "s0" } },
    )
    const session = await new SessionHub(client).connect("s-serial")

    const order: string[] = []
    client.sessions.updateReplaySession = (async (
      _sessionId: string,
      payload: { speed?: ReplaySpeed; status?: "autonomous" },
    ) => {
      if (payload.speed) {
        order.push("speed")
        await sleep(20)
        return { replay_state: { status: "replay", speed: payload.speed } }
      }
      order.push("exit")
      return { replay_state: { status: "autonomous", speed: 5 } }
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需保持调用签名
    }) as any

    const speeding = session.setReplaySpeed(5)
    const exiting = session.exitReplay()
    await Promise.all([speeding, exiting])

    expect(order).toEqual(["speed", "exit"])
    expect(session.getState().replay?.isReplay).toBe(false)
  })

  it("一次控制失败不会卡住后续控制", async () => {
    const socket = new FakeSocket()
    const client = makeClient(
      socket,
      {},
      { "s-recover": { status: "replay", speed: 1, source_session_id: "s0" } },
    )
    const session = await new SessionHub(client).connect("s-recover")

    let calls = 0
    client.sessions.updateReplaySession = (async () => {
      calls++
      if (calls === 1) throw new Error("网络错误")
      return { replay_state: { status: "autonomous", speed: 1 } }
      // biome-ignore lint/suspicious/noExplicitAny: 测试替身只需保持调用签名
    }) as any

    await expect(session.setReplaySpeed(5)).rejects.toThrow("网络错误")
    await session.exitReplay()

    expect(session.getState().replay?.isReplay).toBe(false)
  })

  it("只读身份看得到回放状态，但改不动", async () => {
    const socket = new FakeSocket()
    const client = makeClient(
      socket,
      {},
      { "s-shared": { status: "replay", speed: 1 } },
      { "s-shared": "viewer" },
    )
    const session = await new SessionHub(client).connect("s-shared")

    expect(session.getState().replay?.isReplay).toBe(true)
    expect(session.getState().viewerRole).toBe("viewer")

    await session.setReplaySpeed(5)
    await session.exitReplay()
    expect(client.sessions.updateReplaySession).not.toHaveBeenCalled()
    expect(session.getState().replay?.speed).toBe(1)
  })

  it("回放冲突只交给最先注册的交互处理器", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const first = vi.fn(({ respond }: AgentSessionEvents["replayMismatch"]) =>
      respond("keep_replay"),
    )
    const second = vi.fn(({ respond }: AgentSessionEvents["replayMismatch"]) =>
      respond("continue_replay"),
    )
    session.on("replayMismatch", first)
    session.on("replayMismatch", second)

    socket.fire("replay:input_mismatch", {
      session_id: "s1",
      actual_message: "新输入",
      expected_message: "原输入",
    })

    expect(first).toHaveBeenCalledOnce()
    expect(second).not.toHaveBeenCalled()
    expect(socket.emittedEvents("chat:send").at(-1)?.data).toMatchObject({
      session_id: "s1",
      replay_decision: "keep_replay",
    })
  })

  it("logoutToken 会清空当前身份的会话并断开实时连接", () => {
    const client = new BladeClient({ baseUrl: "https://blade.example.com" })
    client.setToken("old-token")
    const disposeAll = vi.spyOn(client.hub, "disposeAll")
    const disconnect = vi.spyOn(client.hub, "disconnect")

    client.logoutToken()

    expect(disposeAll).toHaveBeenCalledOnce()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it("rewind 后权威历史为空时清空旧消息", async () => {
    const socket = new FakeSocket()
    const turnsBySession = {
      s1: [makeTurn({ turn_id: "before-rewind", blocks: [textBlock("旧消息")] })],
    }
    const client = makeClient(socket, turnsBySession)
    const session = await new SessionHub(client).connect("s1")
    expect(session.getState().messages).toHaveLength(1)

    turnsBySession.s1 = []
    socket.fire("session:rewind", { session_id: "s1", checkpoint_id: "root" })
    await vi.waitFor(() => expect(session.getState().messages).toHaveLength(0))

    expect(session.getState().turns).toHaveLength(0)
  })

  it("turn:end 先冲刷 pending patch 再落地（不丢中间态派生事件）", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "a1", sequence: 1, status: "streaming", blocks: [] }),
      session_id: "s1",
    })
    socket.fire("turn:patch", {
      ...makePatch(makeTurn({ turn_id: "a1", status: "streaming", blocks: [textBlock("部分")] }), 2),
      session_id: "s1",
    })
    socket.fire("turn:end", {
      ...makeTurn({ turn_id: "a1", sequence: 3, status: "completed", blocks: [textBlock("最终")] }),
      session_id: "s1",
    })
    expect(session.getState().messages.at(-1)?.content).toBe("最终")
    await sleep(60)
    expect(session.getState().messages.at(-1)?.content).toBe("最终")
  })

  it("多实例隔离：两个 sessionId 各自收各自的事件", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const s1 = await hub.connect("s1")
    const s2 = await hub.connect("s2")

    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "t1", sequence: 1, blocks: [textBlock("给一号")] }),
      session_id: "s1",
    })
    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "t2", sequence: 1, blocks: [textBlock("给二号")] }),
      session_id: "s2",
    })

    expect(s1.getState().messages.map((m) => m.content)).toEqual(["给一号"])
    expect(s2.getState().messages.map((m) => m.content)).toEqual(["给二号"])

    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "t3", sequence: 9, blocks: [textBlock("无主")] }),
    })
    expect(s1.getState().messages).toHaveLength(1)
    expect(s2.getState().messages).toHaveLength(1)
  })

  it("chat:end 后 isStreaming=false 并触发 chatEnd 语义事件", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const chatEnd = vi.fn()
    session.on("chatEnd", chatEnd)

    socket.fire("chat:start", { session_id: "s1" })
    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().status).toBe("running")

    socket.fire("chat:end", { status: "completed", session_id: "s1" })
    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().status).toBe("completed")
    expect(chatEnd).toHaveBeenCalledTimes(1)
    expect(chatEnd).toHaveBeenCalledWith({ status: "completed" })
  })

  it("回答后整理事件不会把已完成会话重新标成运行中", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
        {
          type: "llm:content:delta",
          payload: { loop_name: "root", content: "完整回答" },
        },
        { type: "chat:end", payload: { loop_name: "root", status: "completed" } },
      ],
    })
    expect(session.getState().isStreaming).toBe(false)

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "a1",
            recaption: "工作已经完成并验证",
            suggestions: ["查看结果", "继续优化", "准备发布"],
          },
        },
      ],
    })

    expect(session.getState().isStreaming).toBe(false)
    const turn = session.getState().turns.at(-1) as
      | (TurnProjection & {
          post_chat_followup?: {
            assistant_entry_id: string
            recaption: string
          }
        })
      | undefined
    expect(turn?.post_chat_followup).toMatchObject({
      assistant_entry_id: "a1",
      recaption: "工作已经完成并验证",
    })

  })

  it.each(["followup-before-repair", "repair-before-followup"] as const)(
    "终态身份在 %s 顺序下都保留会话小结",
    async (order) => {
      const socket = new FakeSocket()
      const repairResolvers: Array<
        (page: ReturnType<typeof projectedPage>) => void
      > = []
      let fetchCount = 0
      const getSessionTurns = vi.fn(async () => {
        fetchCount += 1
        if (fetchCount === 1) return projectedPage([])
        return new Promise<ReturnType<typeof projectedPage>>((resolve) => {
          repairResolvers.push(resolve)
        })
      })
      const client = {
        options: { baseUrl: "http://test.local" },
        requestCommand: BladeClient.prototype.requestCommand,
        socket: () => socket,
        sessions: { getSessionTurnsPage: getSessionTurns },
      } as unknown as BladeClient
      const session = await new SessionHub(client).connect("s1")
      const terminalTurn = makeTurn({
        turn_id: "answer-123",
        sequence: 1,
        status: "completed",
        blocks: [textBlock("已完成")],
      })
      const followup = {
        assistant_entry_id: "answer-123",
        recaption: "工作已经完成并验证",
        suggestions: ["继续"],
      }

      socket.fire("turn:events", {
        session_id: "s1",
        events: [
          { type: "loop:turn", payload: { loop_name: "root", turn_id: "answer-123" } },
          { type: "llm:content:delta", payload: { loop_name: "root", content: "已完成" } },
          { type: "chat:end", payload: { loop_name: "root", status: "completed" } },
        ],
      })
      await vi.waitFor(() => expect(getSessionTurns).toHaveBeenCalledTimes(2))

      const emitFollowup = () => socket.fire("turn:events", {
        session_id: "s1",
        events: [{ type: "session:post_chat_followup", payload: followup }],
      })
      if (order === "followup-before-repair") emitFollowup()
      repairResolvers.shift()?.({
        ...projectedPage([terminalTurn]),
        nextBefore: "first-repair-committed",
      })
      if (order === "repair-before-followup") {
        await vi.waitFor(() =>
          expect(session.getState().nextBefore).toBe("first-repair-committed"),
        )
        emitFollowup()
      }
      await vi.waitFor(() => expect(getSessionTurns).toHaveBeenCalledTimes(3))
      const authoritativeTurn = session.getState().turns[0]
      expect(authoritativeTurn?.post_chat_followup).toMatchObject(followup)
      repairResolvers.shift()?.({
        ...projectedPage(authoritativeTurn ? [authoritativeTurn] : []),
        nextBefore: "final-repair-committed",
      })
      await vi.waitFor(() =>
        expect(session.getState().nextBefore).toBe("final-repair-committed"),
      )

      await vi.waitFor(() =>
        expect(session.getState().turns[0]?.post_chat_followup).toMatchObject(followup),
      )
    },
  )

  it("完成后的交付耗时只更新观测字段，不会重启会话", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
        {
          type: "llm:content:delta",
          payload: { loop_name: "root", content: "完成", first_token_ms: 180 },
        },
        { type: "chat:end", payload: { loop_name: "root", status: "completed" } },
      ],
    })

    socket.fire("turn:timing", {
      session_id: "s1",
      loop_name: "root",
      turn_id: "a1",
      first_token_delivery_ms: 18.5,
    })

    expect(session.getState()).toMatchObject({
      status: "completed",
      isStreaming: false,
    })
    expect(session.getState().turns.at(-1)?.first_token_delivery_ms).toBe(18.5)
  })

  it("缺失 chat:end 时由当前轮会话小结结束流式状态", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const chatEnd = vi.fn()
    session.on("chatEnd", chatEnd)

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
        {
          type: "llm:content:delta",
          payload: { loop_name: "root", content: "完整回答" },
        },
      ],
    })
    expect(session.getState().isStreaming).toBe(true)

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "session:post_chat_followup",
          payload: {
            assistant_entry_id: "a1",
            recaption: "工作已经完成并验证",
            suggestions: [],
          },
        },
      ],
    })

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().status).toBe("completed")
    expect(chatEnd).toHaveBeenCalledWith({ status: "completed" })
  })

  it("新轮已启动时忽略单独到达的旧轮会话小结", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "旧回答" } },
        { type: "chat:end", payload: { loop_name: "root", status: "completed" } },
      ],
    })
    socket.fire("chat:start", { session_id: "s1" })
    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "user:message", payload: { entry_id: "u2", content: "继续" } },
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a2" } },
      ],
    })

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "session:post_chat_followup",
          payload: { assistant_entry_id: "a1", recaption: "旧轮小结", suggestions: [] },
        },
      ],
    })

    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().status).toBe("running")
  })

  it("旧轮会话小结后已有新轮事件时保留流式状态", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        { type: "loop:turn", payload: { loop_name: "root", turn_id: "a1" } },
        { type: "llm:content:delta", payload: { loop_name: "root", content: "上一轮回答" } },
      ],
    })
    expect(session.getState().isStreaming).toBe(true)

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "session:post_chat_followup",
          payload: { assistant_entry_id: "a1", recaption: "上一轮已完成", suggestions: [] },
        },
        { type: "user:message", payload: { entry_id: "u2", content: "继续处理" } },
      ],
    })

    expect(session.getState().isStreaming).toBe(true)
  })

  it("对话整理事件不会把空闲会话标成回复运行中", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    socket.fire("turn:events", {
      session_id: "s1",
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

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().activeCompaction?.status).toBe("streaming")

    await session.send("整理期间不能发送")
    expect(socket.emittedEvents("chat:send")).toHaveLength(0)
    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "error",
      content: expect.stringContaining("正在整理"),
    })

    socket.fire("turn:events", {
      session_id: "s1",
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

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().activeCompaction).toBeNull()
    expect(session.getState().turns.at(-1)).toMatchObject({
      kind: "compaction",
      status: "completed",
      compaction_id: "cmp-1",
    })
  })

  it("手动整理调用会立即占位并拒绝并发发送", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    const compacting = session.compact()
    expect(session.getState().activeCompaction).toMatchObject({
      status: "streaming",
      trigger: "manual",
    })
    await session.send("整理期间不能发送")
    expect(socket.emittedEvents("chat:send")).toHaveLength(0)

    await expect(compacting).resolves.toMatchObject({ status: "accepted" })
    expect(session.getState().activeCompaction).toBeNull()
    expect(session.getState().compactionPending).toBe(true)
    socket.fire("turn:events", {
      session_id: "s1",
      events: [{ type: "compaction:end", payload: { compaction_id: "cmp-1", trigger: "manual", run_id: "manual-run-1" } }],
    })
    expect(session.getState().compactionPending).toBe(false)
    await session.send("整理结束后可以发送")
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
  })

  it("durable runner snapshots replace only their temporary turn before chat:end", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const send = (events: unknown[]) => socket.fire("turn:events", { session_id: "s1", events })
    send([{ type: "log:delta", step_log_seq: 2, delta_seq: 1, payload: { events: [
      { type: "loop:turn", payload: { loop_name: "root", turn_id: "turn-root" } },
      { type: "llm:content:delta", payload: { loop_name: "root", content: "partial" } },
    ] } }])
    send([{ type: "loop:turn", payload: { loop_name: "agent:child", turn_id: "turn-child" } },
      { type: "llm:content:delta", payload: { loop_name: "agent:child", content: "child" } }])
    const durable = makeTurn({ turn_id: "turn-root", loop_id: "root", sequence: 3,
      blocks: [textBlock("complete answer")], model: "durable-model", duration_ms: 123,
      tool_calls: [{ id: "tool1", tool_name: "Read", display_name: "Read", arguments: "{}", status: "done" }],
    })
    send([{ type: "log:record", log_seq: 3, payload: { kind: "message", events: [
      { type: "turn:snapshot", payload: { turn: durable } },
    ] } }])
    send([{ type: "llm:content:delta", payload: { loop_name: "agent:child", content: " continues" } }])
    expect(session.getState().turns.find((turn) => turn.turn_id === "turn-child")?.blocks).toContainEqual(textBlock("child continues"))
    send([{ type: "log:record", log_seq: 4, payload: { kind: "run_end", events: [
      { type: "chat:end", payload: { status: "completed", chat_run_id: "run1" } },
    ] } }])
    const roots = session.getState().turns.filter((turn) => turn.turn_id === "turn-root")
    expect(roots).toHaveLength(1)
    expect(roots[0]).toMatchObject(durable)
    session.dispose()
  })

  it("Go R5 thinking and tool argument deltas converge to the exact REST snapshot", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const send = (events: unknown[], acknowledge?: () => void) => socket.fire("turn:events", { session_id: "s1", events }, acknowledge)
    const sendDelta = (sequence: number, events: unknown[], acknowledge?: () => void) => send([
      { type: "log:delta", step_log_seq: 1, delta_seq: sequence, payload: { events } },
    ], acknowledge)
    const acknowledge = vi.fn()
    sendDelta(1, runnerStream.wire.slice(0, 2), acknowledge)
    expect(acknowledge).toHaveBeenCalledOnce()
    expect(session.getState().turns[0]?.tool_calls[0]).toMatchObject({
      id: "call", tool_name: "Bash", arguments: "", status: "pending",
    })
    sendDelta(2, [runnerStream.wire[2]])
    expect(session.getState().turns[0]?.tool_calls[0]?.arguments).toBe("")
    for (let i = 3; i < runnerStream.wire.length; i++) sendDelta(i, [runnerStream.wire[i]])
    const durable = runnerStream.turn as TurnProjection
    const live = session.getState().turns[0]
    const blocks = (turn: TurnProjection) => turn.blocks.map((block) => [
      block.type, block.content, block.tool_call_id ?? null,
      block.tool_name ?? null, block.display_name ?? null, block.delivery_id ?? null,
    ])
    expect(blocks(live)).toEqual(blocks(durable))
    expect(live.first_token_ms).toBe(durable.first_token_ms)
    expect(live.model).toBe(durable.model)
    send([{ type: "log:record", log_seq: 2, payload: { kind: "message", events: [
      { type: "turn:snapshot", payload: { turn: durable } },
    ] } }])
    expect(session.getState().turns).toEqual([durable])
    const timed = { ...durable, first_token_delivery_ms: 12.5 }
    send([{ type: "log:record", log_seq: 3, payload: { kind: "turn_timing", events: [
      { type: "turn:snapshot", payload: { turn: timed } },
    ] } }])
    send([{ type: "log:record", log_seq: 4, payload: { kind: "run_end", events: [
      { type: "chat:end", payload: { status: "completed", chat_run_id: "run1" } },
    ] } }])
    const turns = session.getState().turns.filter((turn) => turn.turn_id === durable.turn_id)
    expect(turns).toEqual([timed])
    expect(turns[0]).toMatchObject({
      started_at: runnerStream.message._started_at, has_reported_timing: true,
      duration_ms: 120, first_token_ms: 17, stream_duration_ms: 103,
    })
    session.dispose()
  })

  it("durable file changes refresh the tree after the tool result without changing cwd", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const durable = makeTurn({ turn_id: "file-turn", tool_calls: [
      { id: "write", tool_name: "Write", display_name: "写入文件", arguments: "{}", status: "done", result: "written" },
    ] })
    const refreshed: unknown[] = []
    session.on("workspaceChanged", (event) => {
      expect(session.getState().turns[0]?.tool_calls[0]?.result).toBe("written")
      refreshed.push(event)
    })
    const record = { type: "log:record", log_seq: 2, payload: { kind: "message", events: [
      { type: "turn:snapshot", payload: { turn: durable } },
      { type: "log:notification", payload: { event: { type: "workspace:changed", payload: {
        tool_call_id: "write", function: { name: "Write" }, paths: ["docs/file.txt"],
      } } } },
    ] } }
    socket.fire("turn:events", { session_id: "s1", events: [record] })
    socket.fire("turn:events", { session_id: "s1", events: [record] })
    expect(refreshed).toEqual([{ paths: ["docs/file.txt"] }])
    expect(session.getState().turns).toEqual([durable])
    session.dispose()
  })

  it.each(["created", "updated"] as const)("socket and durable artifact:%s share payload mapping and session isolation", async (kind) => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const session = await hub.connect("s1")
    const other = await hub.connect("other")
    const received: unknown[] = []
    const otherArtifact = vi.fn()
    const otherWorkspace = vi.fn()
    session.on("workspaceChanged", (event) => received.push(event))
    session.on("artifact", (event) => received.push(event))
    other.on("artifact", otherArtifact)
    other.on("workspaceChanged", otherWorkspace)
    const payload = {
      file_path: "docs/report.md", content_type: "markdown", title: "Report", content: "# Report",
      ...(kind === "updated" ? { old_string: "before", new_string: "after" } : {}),
    }
    const expected = [
      { filePath: "docs/report.md" },
      {
        filePath: "docs/report.md", contentType: "markdown", title: "Report", content: "# Report", kind,
        oldString: kind === "updated" ? "before" : undefined,
        newString: kind === "updated" ? "after" : undefined,
      },
    ]
    socket.fire(`artifact:${kind}`, { session_id: "s1", ...payload })
    expect(received).toEqual(expected)
    received.length = 0
    const record = { type: "log:record", log_seq: 1, payload: { kind: "message", events: [
      { type: "log:notification", payload: { event: { type: `artifact:${kind}`, payload } } },
    ] } }
    socket.fire("turn:events", { session_id: "s1", events: [record] })
    socket.fire("turn:events", { session_id: "s1", replayed: true, events: [record] })
    expect(received).toEqual(expected)
    expect(otherArtifact).not.toHaveBeenCalled()
    expect(otherWorkspace).not.toHaveBeenCalled()
    expect(session.getState().turns).toEqual([])
    expect(session.getState().isStreaming).toBe(false)
    hub.disposeAll()
  })

  it.each(["socket", "durable"] as const)("%s artifacts preserve defaults and ignore missing file paths", async (source) => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const artifact = vi.fn()
    const workspace = vi.fn()
    session.on("artifact", artifact)
    session.on("workspaceChanged", workspace)
    let sequence = 0
    const send = (payload: Record<string, unknown>) => {
      if (source === "socket") socket.fire("artifact:created", { session_id: "s1", ...payload })
      else socket.fire("turn:events", { session_id: "s1", events: [{
        type: "log:record", log_seq: ++sequence, payload: { events: [
          { type: "log:notification", payload: { event: { type: "artifact:created", payload } } },
        ] },
      }] })
    }
    send({})
    send({ file_path: "" })
    expect(artifact).not.toHaveBeenCalled()
    expect(workspace).not.toHaveBeenCalled()
    send({ file_path: "notes.txt" })
    expect(workspace).toHaveBeenCalledWith({ filePath: "notes.txt" })
    expect(artifact).toHaveBeenCalledWith({
      filePath: "notes.txt", contentType: "", title: "notes.txt", content: "", kind: "created",
      oldString: undefined, newString: undefined,
    })
    session.dispose()
  })

  it.each(["live", "bootstrap", "reconnect"] as const)("real Go Write refreshes files without historical preview effects (%s)", async (source) => {
    const fixture = JSON.parse(readFileSync(new URL(
      "../../../../ba/internal/runner/testdata/artifact_events.json", import.meta.url,
    ), "utf8")) as {
      records: Array<{ log_seq: number; events: RawEvent[] }>
      expected_artifact: { file_path: string; content_type: string; title: string; content: string }
    }
    const turns = fixture.records.flatMap((record) => record.events
      .filter((event) => event.type === "turn:snapshot")
      .map((event) => event.payload.turn as unknown as TurnProjection))
    const socket = new FakeSocket()
    const history: Record<string, TurnProjection[]> = source === "live" ? {} : { s1: turns }
    const received: AgentSessionEvents["artifact"][] = []
    const changes: AgentSessionEvents["workspaceChanged"][] = []
    const events = fixture.records.map((record) => ({ type: "log:record", log_seq: record.log_seq, payload: record }))
    const replayOnSubscribe = (event: string) => {
      if (event === "session:subscribe") socket.fire("turn:events", { session_id: "s1", replayed: true, events })
    }
    if (source === "bootstrap") socket.beforeAck = replayOnSubscribe
    const session = await new SessionHub(makeClient(socket, history)).connect("s1", { setup: (created) => {
      created.on("workspaceChanged", (event) => changes.push(event))
      created.on("artifact", (event) => {
        expect(created.getState().turns.some((turn) => turn.tool_calls.some((call) =>
          call.tool_name.endsWith("Write") && call.status === "done"))).toBe(true)
        expect(changes.at(-1)).toEqual({ filePath: event.filePath })
        received.push(event)
      })
    } })
    history.s1 = turns
    if (source === "live") socket.fire("turn:events", { session_id: "s1", events })
    if (source === "reconnect") {
      socket.beforeAck = replayOnSubscribe
      await session._rejoinAfterReconnect()
    }
    const expected = fixture.expected_artifact
    expect(received).toEqual(source === "live" ? [{
      filePath: expected.file_path, contentType: expected.content_type, title: expected.title,
      content: expected.content, kind: "created", oldString: undefined, newString: undefined,
    }] : [])
    expect(changes).toContainEqual({ filePath: expected.file_path })
    expect(session.getState().turns).toEqual(turns)
    expect(session.getState().isStreaming).toBe(false)
    const refreshes = changes.length
    await session._rejoinAfterReconnect()
    expect(socket.emittedEvents("session:subscribe").at(-1)?.data).toMatchObject({
      after_log_seq: fixture.records.at(-1)?.log_seq,
    })
    socket.fire("turn:events", { session_id: "s1", replayed: true, events })
    expect(received).toHaveLength(source === "live" ? 1 : 0)
    expect(changes).toHaveLength(refreshes)
    expect(session.getState().turns).toEqual(turns)
    session.dispose()
  })

  it("log reconciliation keeps the subscription while a live Write overtakes history", async () => {
    const fixture = JSON.parse(readFileSync(new URL(
      "../../../../ba/internal/runner/testdata/artifact_events.json", import.meta.url,
    ), "utf8")) as { records: Array<{ log_seq: number; events: RawEvent[] }> }
    const records = fixture.records.map((record) => ({ type: "log:record", log_seq: record.log_seq, payload: record }))
    const turns = fixture.records.flatMap((record) => record.events
      .filter((event) => event.type === "turn:snapshot")
      .map((event) => event.payload.turn as unknown as TurnProjection))
    const socket = new FakeSocket()
    const history: Record<string, TurnProjection[]> = {}
    const client = makeClient(socket, history)
    let releaseHistory!: () => void
    const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve })
    let historyStarted!: () => void
    const historyPending = new Promise<void>((resolve) => { historyStarted = resolve })
    let reads = 0
    vi.mocked(client.sessions.getSessionTurnsPage).mockImplementation(async () => {
      const page = projectedPage(history.s1 ?? [])
      if (++reads === 2) {
        historyStarted()
        await historyGate
      }
      return page
    })
    let subscriptions = 0
    socket.beforeAck = (event) => {
      if (event !== "session:subscribe") return
      subscriptions += 1
      if (subscriptions > 6) return
      socket.fire("turn:events", { session_id: "s1", replayed: true,
        events: [{ type: "log:retract", payload: {} }, ...(history.s1 ? records : [])] })
    }
    const hub = new SessionHub(client)
    const artifacts: AgentSessionEvents["artifact"][] = []
    const session = await hub.connect("s1", { setup: (created) => {
      created.on("artifact", (event) => artifacts.push(event))
    } })
    try {
      await historyPending
      history.s1 = turns
      socket.fire("turn:events", { session_id: "s1", replayed: false, events: records })
      socket.fire("turn:events", { session_id: "s1", replayed: false, events: records })
      expect(artifacts).toHaveLength(1)
      expect(session.getState().turns).toEqual(turns)
      releaseHistory()
      await sleep(0)
      expect(subscriptions).toBe(1)
      expect(session.getState().turns).toEqual(turns)

      expect(await session.reloadHistory()).toBe(true)
      await sleep(0)
      expect(subscriptions).toBe(2)
      expect(artifacts).toHaveLength(1)

      socket.disconnect()
      socket.connect()
      await sleep(0)
      expect(subscriptions).toBe(3)
      expect(socket.emittedEvents("session:subscribe").at(-1)?.data).toMatchObject({
        after_log_seq: fixture.records.at(-1)?.log_seq,
      })
      expect(artifacts).toHaveLength(1)
      expect(session.getState().turns).toEqual(turns)
    } finally {
      releaseHistory()
      hub.disposeAll()
    }
  })

  it("replay playback lifecycle ends without overwriting its durable snapshot", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const session = await hub.connect("s1")
    const ended: unknown[] = []
    hub.on("runEnded", (event) => ended.push(event))
    const send = (events: unknown[]) => socket.fire("turn:events", { session_id: "s1", events })
    const playback = { playback_id: "play1", replayed: true }
    send([{ type: "replay:start", payload: playback },
      { type: "loop:turn", payload: { ...playback, turn_id: "replay1", loop_name: "root" } },
      { type: "llm:content:delta", payload: { ...playback, turn_id: "replay1", loop_name: "root", content: "part" } },
    ])
    expect(session.getState().status).toBe("running")
    const durable = makeTurn({ turn_id: "replay1", blocks: [textBlock("complete")], duration_ms: 321,
      tool_calls: [{ id: "tool1", tool_name: "Read", display_name: "Read", arguments: "{}", status: "done" }],
    })
    send([{ type: "log:record", log_seq: 1, payload: { kind: "message", events: [
      { type: "turn:snapshot", payload: { turn: durable } },
    ] } }])
    send([{ type: "replay:state", payload: { ...playback, replay_state: { status: "autonomous", speed: 5 } } },
      { type: "replay:end", payload: { ...playback, status: "completed" } },
    ])
    expect(session.getState().status).toBe("completed")
    expect(session.getState().turns).toHaveLength(1)
    expect(session.getState().turns[0]).toMatchObject(durable)
    expect(ended).toEqual([{ sessionId: "s1", status: "completed", queued: false, replayed: true }])
    session.dispose()
  })

  it("replay recovery reconciles a lost lifecycle end without ordinary run controls", async () => {
    const socket = new FakeSocket()
    const hub = new SessionHub(makeClient(socket))
    const session = await hub.connect("s1")
    const updates: unknown[] = []
    hub.on("sessionUpdated", (event) => updates.push(event))
    socket.fire("turn:events", { session_id: "s1", events: [
      { type: "replay:start", payload: { playback_id: "lost", replayed: true } },
    ] })
    expect(session.getState().isStreaming).toBe(true)
    socket.fire("turn:events", { session_id: "s1", events: [
      { type: "replay:state", payload: { status: "interrupted", replayed: true, reconciled: true } },
    ] })
    expect(session.getState().status).toBe("interrupted")
    expect(session.getState().isStreaming).toBe(false)
    expect(updates).toEqual([{ sessionId: "s1", data: { status: "interrupted", replayed: true, reconciled: true } }])
    session.dispose()
  })

  it.each(["completed", "failed", "interrupted"] as const)("durable compaction %s survives a delayed temporary start", async (status) => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const builder = new ClientProjectionBuilder()
    const [update] = builder.processBatch([{
      type: status === "completed" ? "compaction:end" : status === "failed" ? "compaction:error" : "compaction:abort",
      payload: { compaction_id: "cmp-1", trigger: "manual" },
    }])
    if (update.kind !== "upsert") throw new Error("missing compaction")
    socket.fire("turn:events", { session_id: "s1", events: [{
      type: "log:record", log_seq: 1, payload: { events: [{ type: "turn:snapshot", payload: { turn: update.turn } }] },
    }] })
    socket.fire("turn:events", { session_id: "s1", events: [{
      type: "compaction:start", payload: { compaction_id: "cmp-1", trigger: "manual" },
    }] })
    expect(session.getState().activeCompaction).toBeNull()
    expect(session.getState().turns.at(-1)?.status).toBe(status)
    await session.send("整理结束后继续")
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    session.dispose()
  })

  it("runner 日志订阅的整理结束通知同样解除手动整理占位", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    await expect(session.compact()).resolves.toMatchObject({ status: "accepted" })
    expect(session.getState().compactionPending).toBe(true)
    socket.fire("turn:events", { session_id: "s1", events: [{ type: "log:record", log_seq: 5, payload: { events: [
      { type: "log:notification", payload: { event: { type: "compaction:end", payload: { compaction_id: "cmp-1", run_id: "manual-run-1" } } } },
    ] } }] })
    expect(session.getState().compactionPending).toBe(false)
  })

  it.each(["compaction:end", "compaction:error", "compaction:abort"])(
    "manual %s before the ACK is matched to its accepted run",
    async (type) => {
      const socket = new FakeSocket()
      const session = await new SessionHub(makeClient(socket)).connect("s1")
      socket.beforeAck = (event) => {
        if (event !== "chat:compact") return
        socket.fire("turn:events", { session_id: "s1", events: [{
          type: "log:record", log_seq: 1, payload: { kind: "run_rejected", events: [{
            type: "log:notification", payload: { event: {
              type, payload: { run_id: "manual-run-1", trigger: "manual", reason: "busy" },
            } },
          }] },
        }] })
        expect(session.getState().compactionPending).toBe(true)
      }
      await expect(session.compact()).resolves.toMatchObject({ status: "accepted", run_id: "manual-run-1" })
      expect(session.getState().compactionPending).toBe(false)
      expect(session.getState().activeCompaction).toBeNull()
      session.dispose()
    },
  )

  it.each(["compaction:end", "compaction:error", "compaction:abort"])(
    "manual %s after the ACK ignores unrelated runs and repeated replay",
    async (type) => {
      const socket = new FakeSocket()
      const session = await new SessionHub(makeClient(socket)).connect("s1")
      let seq = 0
      const deliver = (runId?: string, replayed = false, repeat = false) => socket.fire("turn:events", {
        session_id: "s1", replayed, events: [{ type: "log:record", log_seq: repeat ? seq : ++seq,
          payload: { kind: "run_end", events: [{ type: "log:notification", payload: { event: {
            type, payload: { run_id: runId, trigger: "manual", compaction_id: "independent-summary-id" },
          } } }] } }],
      })
      await session.compact()
      deliver("another-client-run")
      deliver()
      expect(session.getState().compactionPending).toBe(true)
      deliver("manual-run-1")
      expect(session.getState().compactionPending).toBe(false)
      socket.ackResponses["chat:compact"] = { status: "accepted", run_id: "manual-run-2" }
      socket.beforeAck = (event) => {
        if (event === "chat:compact") deliver("manual-run-1", true)
      }
      await session.compact()
      expect(session.getState().compactionPending).toBe(true)
      deliver("manual-run-1", true, true)
      expect(session.getState().compactionPending).toBe(true)
      deliver("manual-run-2", true)
      expect(session.getState().compactionPending).toBe(false)
      session.dispose()
    },
  )

  it("two clients compacting the same session settle only their own ticket", async () => {
    const left = new FakeSocket()
    const right = new FakeSocket()
    right.ackResponses["chat:compact"] = { status: "accepted", run_id: "manual-run-2" }
    const first = await new SessionHub(makeClient(left)).connect("s1")
    const second = await new SessionHub(makeClient(right)).connect("s1")
    await Promise.all([first.compact(), second.compact()])
    const deliver = (runId: string, seq: number) => {
      for (const socket of [left, right]) socket.fire("turn:events", { session_id: "s1", events: [{
        type: "log:record", log_seq: seq, payload: { kind: "run_rejected", events: [{
          type: "log:notification", payload: { event: {
            type: "compaction:error", payload: { run_id: runId, reason: "busy", trigger: "manual" },
          } },
        }] },
      }] })
    }
    deliver("manual-run-1", 1)
    expect(first.getState().compactionPending).toBe(false)
    expect(second.getState().compactionPending).toBe(true)
    deliver("manual-run-2", 2)
    expect(second.getState().compactionPending).toBe(false)
    first.dispose()
    second.dispose()
  })

  it("can stop an explicit execution without a session-wide cancel", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    await session.stop("old-execution")
    expect(socket.emittedEvents("chat:stop")[0]?.data).toEqual({ session_id: "s1", chat_run_id: "old-execution" })
    session.dispose()
  })

  it("a terminal before the manual ACK makes its waiting cancel idle", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.beforeAck = (event) => {
      if (event !== "chat:compact") return
      socket.fire("turn:events", { session_id: "s1", events: [{
        type: "compaction:end", payload: { run_id: "manual-run-1", compaction_id: "summary-id" },
      }] })
    }
    const compacting = session.compact()
    const stopping = session.stop()
    await compacting
    await expect(stopping).resolves.toEqual({ status: "idle" })
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    expect(session.getState().compactionPending).toBe(false)
    session.dispose()
  })

  it("reconnect resumes the durable cursor while manual admission is pending", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    await session.compact()
    socket.fire("turn:events", { session_id: "s1", events: [
      { type: "log:record", log_seq: 8, payload: { kind: "message", events: [] } },
    ] })
    socket.beforeAck = (event, data) => {
      if (event !== "session:subscribe") return
      expect(data).toMatchObject({ after_log_seq: 8 })
      socket.fire("turn:events", { session_id: "s1", replayed: true, events: [{
        type: "log:record", log_seq: 9, payload: { kind: "run_rejected", events: [{
          type: "log:notification", payload: { event: {
            type: "compaction:error", payload: { run_id: "manual-run-1", trigger: "manual", reason: "busy" },
          } },
        }] },
      }] })
    }
    socket.fire("disconnect")
    expect(session.getState().compactionPending).toBe(true)
    socket.fire("connect")
    await vi.waitFor(() => expect(session.getState().compactionPending).toBe(false))
    session.dispose()
  })

  it("manual cancellation waits for the existing ACK and targets only its run", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.deferAcks = true
    const compacting = session.compact()
    const stopping = session.stop()
    await Promise.resolve()
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    socket.flushNextAck()
    await compacting
    await vi.waitFor(() => expect(socket.emittedEvents("chat:stop")).toHaveLength(1))
    expect(socket.emittedEvents("chat:stop")[0]?.data).toEqual({ session_id: "s1", chat_run_id: "manual-run-1" })
    socket.flushNextAck()
    await expect(stopping).resolves.toEqual({ status: "idle" })
    expect(session.getState().compactionPending).toBe(true)
    socket.fire("turn:events", { session_id: "s1", events: [{
      type: "compaction:abort", payload: { run_id: "manual-run-1", compaction_id: "summary-id" },
    }] })
    expect(session.getState().compactionPending).toBe(false)
    session.dispose()
  })

  it.each(["accepted", "idle", "error"])("stop ACK %s cannot finalize manual compaction", async (status) => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    await session.compact()
    socket.ackResponses["chat:stop"] = { status }
    await session.stop()
    expect(socket.emittedEvents("chat:stop")[0]?.data).toMatchObject({ chat_run_id: "manual-run-1" })
    expect(session.getState().compactionPending).toBe(true)
    session.dispose()
  })

  it("a rejected manual ACK never turns a pending cancel into a session-wide stop", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.deferAcks = true
    socket.ackResponses["chat:compact"] = { status: "error", message: "busy" }
    const compacting = session.compact()
    const stopping = session.stop()
    await Promise.resolve()
    socket.flushNextAck()
    await expect(compacting).resolves.toMatchObject({ status: "error" })
    await expect(stopping).resolves.toMatchObject({ status: "error" })
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    expect(session.getState().compactionPending).toBe(false)
    session.dispose()
  })

  it("an uncertain manual ACK rejects cancellation without guessing a run", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.ackErrors["chat:compact"] = new Error("operation has timed out")
    const compacting = session.compact()
    const stopping = session.stop()
    await expect(compacting).rejects.toThrow("operation has timed out")
    await expect(stopping).rejects.toThrow("operation has timed out")
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    expect(session.getState().compactionPending).toBe(false)
    expect(socket.emittedEvents("chat:compact")).toHaveLength(1)
    session.dispose()
  })

  it("an accepted manual ACK without its run ID is a protocol failure", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.ackResponses["chat:compact"] = { status: "accepted" }
    await expect(session.compact()).rejects.toThrow("run_id")
    expect(session.getState().compactionPending).toBe(false)
    expect(session.getState().activeCompaction).toBeNull()
    session.dispose()
  })

  it("手动整理被服务端拒绝后清除占位", async () => {
    const socket = new FakeSocket()
    socket.ackResponses["chat:compact"] = { status: "error", message: "会话正在执行回溯" }
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    await expect(session.compact()).resolves.toMatchObject({ status: "error" })
    expect(session.getState().activeCompaction).toBeNull()
    expect(session.getState().compactionPending).toBe(false)
    await session.send("拒绝后可以再次发送")
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
  })

  it.each(["skipped", "disabled"])("手动整理收到 %s 后允许再次整理", async (status) => {
    const socket = new FakeSocket()
    socket.ackResponses["chat:compact"] = { status }
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    await expect(session.compact()).resolves.toMatchObject({ status })
    await expect(session.compact()).resolves.toMatchObject({ status })
    expect(socket.emittedEvents("chat:compact")).toHaveLength(2)
  })

  it("chat:end status=interrupted 时把 streaming turn 收尾为 interrupted", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("turn:start", {
      ...makeTurn({
        turn_id: "a1",
        sequence: 1,
        status: "streaming",
        blocks: [textBlock("跑到一半")],
        tool_calls: [
          {
            id: "tc1",
            tool_name: "bash:Bash",
            display_name: "Bash",
            arguments: "{}",
            status: "pending",
          },
        ],
      }),
      session_id: "s1",
    })
    socket.fire("chat:end", { status: "interrupted", session_id: "s1" })

    expect(session.getState().status).toBe("interrupted")
    const message = session.getState().messages.at(-1)
    expect(message?.status).toBe("interrupted")
    expect(message?.tool_calls?.[0].status).toBe("cancelled")
  })

  it("onCommand 收到 tool_bridge block 的指令，重复 turn 数据去重", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const handler = vi.fn()
    session.onCommand("map.highlight", handler)

    const bridgeTurn = makeTurn({
      turn_id: "a1",
      sequence: 1,
      status: "completed",
      blocks: [
        {
          type: "tool_bridge",
          content: { action: "map.highlight", payload: { poi: 7 } },
          tool_call_id: "tc-bridge",
        },
      ],
    })
    socket.fire("turn:start", { ...bridgeTurn, session_id: "s1" })

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ poi: 7 }, { toolCallId: "tc-bridge" })

    socket.fire("turn:end", { ...bridgeTurn, session_id: "s1" })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("MCP App 预览在流式和历史保留相同来源、参数和安全元数据", async () => {
    const app = {
      sourceId: "saved-source", resourceUri: "ui://demo/card.html",
      mimeType: "text/html;profile=mcp-app",
      resourceMeta: { ui: { csp: { connectDomains: [] } } },
      toolInput: { rows: [1, 2] }, toolResult: { content: [] },
    }
    const turn = makeTurn({
      turn_id: "app-turn", sequence: 1,
      blocks: [{ type: "tool_ui", tool_call_id: "app-call", content: {
        target: "preview", resourceHTML: "<main>card</main>", height: 240, mcpApp: app,
      } }],
    })
    const liveSocket = new FakeSocket()
    const live = await new SessionHub(makeClient(liveSocket)).connect("s1")
    const onPreview = vi.fn()
    live.on("toolPreview", onPreview)
    liveSocket.fire("turn:start", { ...turn, session_id: "s1" })
    liveSocket.fire("turn:end", { ...turn, session_id: "s1" })
    expect(onPreview).toHaveBeenCalledTimes(1)
    expect(onPreview.mock.calls[0][0].mcpApp).toEqual(app)

    const historical = await new SessionHub(makeClient(new FakeSocket(), { s1: [turn] })).connect("s1")
    const block = historical.getState().turns[0].blocks[0]
    expect(block.content).toEqual(turn.blocks[0].content)
  })

  it("文件 UI 引用每次调用可刷新，同次事件去重，历史保留引用", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onPreview = vi.fn()
    session.on("toolPreview", onPreview)
    const content = {
      target: "preview", height: 240, sourcePath: "/work/report.html",
    }
    const turns = [1, 2].map((id) => makeTurn({
      turn_id: `file-${id}`, sequence: id,
      blocks: [{ type: "tool_ui", tool_call_id: `call-${id}`, content }],
    }))
    for (const turn of turns) {
      socket.fire("turn:start", { ...turn, session_id: "s1" })
      socket.fire("turn:end", { ...turn, session_id: "s1" })
    }
    expect(onPreview).toHaveBeenCalledTimes(2)
    expect(onPreview.mock.calls[0][0].type).toBe("resource-file")
    expect(onPreview.mock.calls[0][0].sourcePath).toBe(content.sourcePath)
    const historical = await new SessionHub(makeClient(new FakeSocket(), { s1: turns })).connect("s1")
    expect(historical.getState().turns[0].blocks[0].content).toEqual(content)
  })

  it("畸形 tool_ui 卡片不发 toolPreview，与界面可见性一致降级", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onPreview = vi.fn()
    session.on("toolPreview", onPreview)

    const malformed = makeTurn({
      turn_id: "bad-ui", sequence: 1,
      blocks: [
        { type: "tool_ui", tool_call_id: "c1", content: { target: "preview", resourceHTML: "<p>x</p>" } },
        { type: "tool_ui", tool_call_id: "c2", content: { target: "sidebar", height: 240, resourceHTML: "<p>x</p>" } },
        { type: "tool_ui", tool_call_id: "c3", content: { target: "preview", height: 240, resourceHTML: "<p>x</p>", mcpApp: { sourceId: "x" } } },
      ],
    })
    socket.fire("turn:start", { ...malformed, session_id: "s1" })
    expect(onPreview).not.toHaveBeenCalled()

    const valid = makeTurn({
      turn_id: "good-ui", sequence: 2,
      blocks: [{ type: "tool_ui", tool_call_id: "c4", content: { target: "preview", height: 240, resourceHTML: "<p>ok</p>" } }],
    })
    socket.fire("turn:start", { ...valid, session_id: "s1" })
    expect(onPreview).toHaveBeenCalledTimes(1)
    expect(onPreview.mock.calls[0][0]).toMatchObject({
      toolCallId: "c4", type: "resource-html", content: "<p>ok</p>",
    })
  })

  it("onCommand 注册前到达的指令被缓冲补投", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("turn:start", {
      ...makeTurn({
        turn_id: "a1",
        sequence: 1,
        blocks: [
          {
            type: "tool_bridge",
            content: { action: "chart.render", payload: { rows: 3 } },
            tool_call_id: "tc1",
          },
        ],
      }),
      session_id: "s1",
    })

    const handler = vi.fn()
    session.onCommand("chart.render", handler)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ rows: 3 }, { toolCallId: "tc1" })
  })

  it("send 正常发送：注入乐观 user 消息并 emit chat:send", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    await session.send("你好", { mode: "executing" })

    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().messages.at(-1)).toMatchObject({ role: "user", content: "你好" })
    const optimisticTurnId = session.getState().turns.at(-1)?.turn_id
    const sendEvents = socket.emittedEvents("chat:send")
    expect(sendEvents).toHaveLength(1)
    expect(sendEvents[0].data).toMatchObject({
      session_id: "s1",
      message: "你好",
      mode: "executing",
      client_request_id: optimisticTurnId?.slice("local-user-".length),
    })
  })

  it("题卡回答也注入乐观 user 消息", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    await session.send("继续", {
      askUserAnswer: {
        tool_call_id: "ask-1",
        selections: { 0: [0] },
        custom: {},
      },
    })

    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "user",
      content: "继续",
      entry_id: expect.stringMatching(/^local-user-/),
    })
    expect(session.getState().askAnswers["ask-1"]).toEqual({
      selections: { 0: [0] },
      custom: {},
    })
  })

  it("服务端确认用户消息时保留乐观消息的渲染 ID", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")

    await session.send("你好")
    const optimisticRenderId = session.getState().messages.at(-1)?.entry_id
    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "user:message",
          payload: { entry_id: "server-user-1", display_content: "你好" },
        },
      ],
    })

    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "user",
      entry_id: "server-user-1",
      render_id: optimisticRenderId,
      status: "completed",
    })

    socket.fire("turn:events", {
      session_id: "s1",
      events: [
        {
          type: "loop:turn",
          payload: { loop_name: "root", turn_id: "assistant-1" },
        },
      ],
    })
    expect(session.getState().messages[0]).toMatchObject({
      entry_id: "server-user-1",
      render_id: optimisticRenderId,
    })
  })

  it("服务端未接受发送时回滚乐观用户消息", async () => {
    const socket = new FakeSocket()
    socket.ackResponses["chat:send"] = {
      status: "error",
      message: "Session is being compacted",
    }
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.beforeAck = (event) => {
      if (event !== "chat:send") return
      socket.connected = false
      socket.fire("disconnect")
      socket.fire("turn:events", {
        session_id: "s1",
        events: [
          {
            type: "compaction:start",
            payload: {
              loop_name: "root",
              compaction_id: "cmp-concurrent",
              trigger: "manual",
              tokens_before: 12_000,
            },
          },
        ],
      })
    }

    await session.send("不能丢失的草稿")

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().connection).toBe("disconnected")
    expect(session.getState().activeCompaction).toMatchObject({
      compaction_id: "cmp-concurrent",
      status: "streaming",
    })
    expect(session.getState().messages.some((message) => message.role === "user")).toBe(false)
    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "error",
      content: "Session is being compacted",
    })
  })

  it("宿主接管指令通道时，追问与题卡回答都经宿主发送", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const transport = vi.fn(async () => ({ status: "accepted" }))
    ;(client.options as { commandTransport?: unknown }).commandTransport = transport
    const hub = new SessionHub(client)
    for (const answer of [undefined, { tool_call_id: "ask", selections: {}, custom: { "0": "确认" } }]) {
      const id = answer ? "host-answer" : "host-followup"
      const session = await hub.connect(id)
      await expect(session.send("继续", { mode: "executing", askUserAnswer: answer })).resolves.toBe(true)
      expect(transport).toHaveBeenLastCalledWith(
        "chat:send",
        expect.objectContaining({ session_id: id, askuser_answer: answer }),
        expect.any(Function),
      )
    }
    expect(socket.emittedEvents("chat:send")).toHaveLength(0)
  })

  it("attachApp 在每次发送前读取一次最新页面上下文", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-app")
    const getContext = vi.fn(() => ({ route: "/books", selectedBookId: "book-42" }))

    await session.attachApp({
      cli: {
        command: "library",
        runtime: "python",
        source: new Blob(["print('ok')"]),
      },
      getContext,
    })
    await session.send("这本书借出了吗？")

    expect(client.sessions.attachAppCli).toHaveBeenCalledWith(
      "s-app",
      expect.objectContaining({ command: "library", runtime: "python" }),
    )
    expect(getContext).toHaveBeenCalledTimes(1)
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({
      message: "这本书借出了吗？",
      app_context: { route: "/books", selectedBookId: "book-42" },
    })
  })

  it.each([false, true])("attachApp 运行中发送沿用当前上下文，排队=%s", async (queueWhenRunning) => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-app-active")
    const getContext = vi.fn(() => ({ route: "/books" }))
    await session.attachApp({ getContext })
    socket.fire("chat:start", { session_id: "s-app-active" })
    await expect(session.send("继续分析", { queueWhenRunning })).resolves.toBe(true)
    expect(getContext).not.toHaveBeenCalled()
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({
      message: "继续分析", app_context: undefined, queue_when_running: queueWhenRunning,
    })
  })

  it("getContext 未完成时拒绝第二次发送", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-app-pending")
    let resolveContext!: (context: Record<string, unknown>) => void
    const pendingContext = new Promise<Record<string, unknown>>((resolve) => {
      resolveContext = resolve
    })
    const getContext = vi.fn(() => pendingContext)

    await session.attachApp({ getContext })
    const firstSend = session.send("第一条")
    await vi.waitFor(() => expect(getContext).toHaveBeenCalledTimes(1))
    // getContext 异步读取期间，第一条消息已立即乐观上屏并进入流式等待态
    expect(session.getState().isStreaming).toBe(true)
    expect(
      session
        .getState()
        .messages.filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["第一条"])
    await session.send("第二条")
    resolveContext({ route: "/books" })
    await firstSend

    expect(getContext).toHaveBeenCalledTimes(1)
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({ message: "第一条" })
    expect(
      session
        .getState()
        .messages.filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual(["第一条"])
  })

  it("getContext 读取期间调用 stop 会立即撤回本地发送且后续不会补发 chat:send", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-app-stop")
    let resolveContext!: (context: Record<string, unknown>) => void
    const pendingContext = new Promise<Record<string, unknown>>((resolve) => {
      resolveContext = resolve
    })
    const getContext = vi.fn(() => pendingContext)

    await session.attachApp({ getContext })
    const firstSend = session.send("待取消消息")
    await vi.waitFor(() => expect(getContext).toHaveBeenCalledTimes(1))
    expect(session.getState().isStreaming).toBe(true)

    const stopResult = await session.stop()
    expect(stopResult).toMatchObject({ status: "stopped" })
    await expect(firstSend).resolves.toBe(false)
    expect(session.getState().isStreaming).toBe(false)
    expect(
      session.getState().messages.filter((message) => message.role === "user"),
    ).toHaveLength(0)

    // 迟到的 getContext 解析不会触发 chat:send，也不会阻碍下一条正常发送
    resolveContext({ route: "/late" })
    await sleep(10)
    expect(socket.emittedEvents("chat:send")).toHaveLength(0)

    await session.attachApp({ getContext: () => ({ route: "/fresh" }) })
    await expect(session.send("下一条正常消息")).resolves.toBe(true)
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({
      message: "下一条正常消息",
      app_context: { route: "/fresh" },
    })
  })

  it("getContext 不可序列化时阻止发送且不留下用户消息", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-app-error")
    const circular: Record<string, unknown> = {}
    circular.self = circular

    await session.attachApp({
      getContext: () => circular,
    })
    await session.send("不会发出")

    expect(socket.emittedEvents("chat:send")).toHaveLength(0)
    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "error",
    })
    expect(session.getState().messages.at(-1)?.content).toContain("读取应用上下文失败")

    await session.attachApp({ getContext: () => ({ route: "/recovered" }) })
    await session.send("恢复后发出")
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({
      message: "恢复后发出",
      app_context: { route: "/recovered" },
    })
  })

  it("运行中提交由服务端改道排队：撤回乐观消息并装上权威快照", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("chat:start", { session_id: "s1" })
    expect(session.getState().isStreaming).toBe(true)

    socket.ackResponses["chat:send"] = {
      status: "queued",
      running: true,
      session_id: "s1",
      revision: 3,
      paused: false,
      pause_reason: null,
      items: [
        {
          id: "qm_1",
          content: "插不进去的话",
          position: 0,
          version: 1,
          status: "pending",
          created_at: "2026-09-11T00:00:00Z",
          updated_at: "2026-09-11T00:00:00Z",
        },
      ],
    }

    const accepted = await session.send("插不进去的话", { queueWhenRunning: true })

    expect(accepted).toBe(true)
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(socket.emittedEvents("chat:send")[0].data).toMatchObject({
      message: "插不进去的话",
      queue_when_running: true,
    })
    expect(
      session.getState().turns.some(
        (turn) => turn.role === "user" && turn.turn_id.startsWith("local-user-"),
      ),
    ).toBe(false)
    expect(session.getState().queue.items.map((item) => item.content)).toEqual(["插不进去的话"])
    expect(session.getState().isStreaming).toBe(true)
  })

  it("改道排队但服务端没有运行（队列暂停）时不留流式标记", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.ackResponses["chat:send"] = {
      status: "queued",
      running: false,
      session_id: "s1",
      revision: 4,
      paused: true,
      pause_reason: "user_stop",
      items: [
        {
          id: "qm_2",
          content: "暂停期间这条",
          position: 0,
          version: 1,
          status: "pending",
          created_at: "2026-09-11T00:00:00Z",
          updated_at: "2026-09-11T00:00:00Z",
        },
      ],
    }

    await expect(session.send("暂停期间这条", { queueWhenRunning: true })).resolves.toBe(true)

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().queue.paused).toBe(true)
    expect(session.getState().queue.items.map((item) => item.content)).toEqual([
      "暂停期间这条",
    ])
  })

  it("默认运行中发送引导消息，并在接收确认后完成乐观消息", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("chat:start", { session_id: "s1" })
    expect(session.getState().isStreaming).toBe(true)

    await expect(session.send("调整方向")).resolves.toBe(true)

    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(session.getState().messages.at(-1)).toMatchObject({ role: "user", status: "completed" })
    expect(session.getState().isStreaming).toBe(true)
  })

  it.each([
    ["live", 0], ["live", 3001],
    ["history", 0], ["history", 3001],
    ["detail", 0], ["detail", 3001],
  ] as const)("%s 恢复的追问等待在 %dms 后回答不会自动停止", async (source, delay) => {
    let now = 100_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s1")
    // Exercise restored waiting inside a previous completion's stop window too.
    socket.fire("chat:end", { session_id: "s1", status: "completed" })
    await session.reloadHistory()
    if (source === "live") {
      socket.fire("chat:end", { session_id: "s1", status: "paused" })
    } else if (source === "history") {
      vi.mocked(client.sessions.getSessionTurnsPage).mockResolvedValue(projectedPage([
        makeTurn({ tool_calls: [makeToolCall({ id: "q1", tool_name: "AskUserQuestion", status: "awaiting_answer" })] }),
      ]))
      await session.reloadHistory()
    } else {
      vi.mocked(client.sessions.getSession).mockResolvedValue({ status: "waiting_for_input" } as never)
      socket.fire("disconnect", "transport close")
      socket.fire("connect")
      await vi.waitFor(() => expect(session.getState().status).toBe("waiting_for_input"))
    }
    expect(session.getState().status).toBe("waiting_for_input")
    now += delay
    const askUserAnswer = { tool_call_id: "q1", answer: "继续" }
    await expect(session.send("继续", { askUserAnswer })).resolves.toBe(true)
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    expect(socket.emittedEvents("chat:send")[0]?.data).toMatchObject({ askuser_answer: askUserAnswer })
    session.dispose()
  })

  it("问题先投影、暂停终态后到时保留回答，等待收尾后才发送", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("chat:start", { session_id: "s1" })
    session._handleTurnEnd(makeTurn({ tool_calls: [makeToolCall({ id: "q1", tool_name: "AskUserQuestion", status: "awaiting_answer" })] }))
    expect(session.getState()).toMatchObject({ status: "waiting_for_input", isStreaming: true })
    const answer = { tool_call_id: "q1", answer: "继续" }
    const sending = session.send("继续", { askUserAnswer: answer })
    await Promise.resolve()
    expect(socket.emittedEvents("chat:send")).toHaveLength(0)
    socket.fire("chat:end", { session_id: "s1", status: "paused" })
    await expect(sending).resolves.toBe(true)
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    expect(socket.emittedEvents("chat:send")[0]?.data).toMatchObject({ askuser_answer: answer })
    session.dispose()
  })

  it.each([
    ["disconnect", "connection_lost"], ["dispose", "session_disposed"],
    ["failed", "question_not_ready"], ["interrupted", "question_not_ready"],
    ["timeout", "question_not_ready"],
  ])("等待暂停期间 %s 会明确结束发送且不提交回答", async (boundary, code) => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("chat:start", { session_id: "s1" })
    session._handleTurnEnd(makeTurn({ tool_calls: [makeToolCall({ id: "q1", tool_name: "AskUserQuestion", status: "awaiting_answer" })] }))
    vi.useFakeTimers()
    try {
      const sending = session.send("继续", { askUserAnswer: { tool_call_id: "q1", answer: "继续" } })
      const rejected = expect(sending).rejects.toMatchObject({ code })
      if (boundary === "disconnect") socket.fire("disconnect", "transport close")
      else if (boundary === "dispose") session.dispose()
      else if (boundary === "timeout") await vi.advanceTimersByTimeAsync(30_000)
      else socket.fire("chat:end", { session_id: "s1", status: boundary })
      await rejected
      expect(socket.emittedEvents("chat:send")).toHaveLength(0)
      expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
      expect(session.getState().askAnswers.q1).toBeUndefined()
      // Failure releases sendPending so the persisted answer can be retried.
      if (boundary !== "dispose") {
        session._setConnection("connected")
        socket.fire("chat:end", { session_id: "s1", status: "paused" })
        await expect(session.send("继续", { askUserAnswer: { tool_call_id: "q1", answer: "继续" } })).resolves.toBe(true)
      }
      session.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("追问等待时普通文本回答也不自动停止，显式停止仍发送", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("chat:end", { session_id: "s1", status: "paused" })
    await expect(session.send("继续")).resolves.toBe(true)
    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
    socket.fire("chat:end", { session_id: "s1", status: "paused" })
    await session.stop()
    expect(socket.emittedEvents("chat:stop")).toHaveLength(1)
    session.dispose()
  })

  it("普通完成后立即发送仍先收尾再发送", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("chat:end", { session_id: "s1", status: "completed" })
    await expect(session.send("下一条")).resolves.toBe(true)
    expect(socket.emitted.filter(({ event }) => event === "chat:stop" || event === "chat:send").map(({ event }) => event))
      .toEqual(["chat:stop", "chat:send"])
    session.dispose()
  })

  it("运行中提交不会触发上一轮收尾的停止逻辑", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("chat:start", { session_id: "s1" })
    socket.fire("chat:end", { session_id: "s1", status: "completed" })
    socket.fire("chat:start", { session_id: "s1" })

    await expect(session.send("运行中这条", { queueWhenRunning: true })).resolves.toBe(true)

    expect(socket.emittedEvents("chat:stop")).toHaveLength(0)
  })

  it("排队 ack 的 running 不会把已经结束的运行重新置为流式中", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("chat:start", { session_id: "s1" })
    socket.ackResponses["chat:send"] = {
      status: "queued",
      running: true,
      session_id: "s1",
      revision: 5,
      paused: true,
      pause_reason: "user_stop",
      items: [
        {
          id: "qm_9",
          content: "运行中这条",
          position: 0,
          version: 1,
          status: "pending",
          created_at: "2026-09-11T00:00:00Z",
          updated_at: "2026-09-11T00:00:00Z",
        },
      ],
    }
    socket.deferAcks = true
    const sending = session.send("运行中这条", { queueWhenRunning: true })
    await vi.waitFor(() => expect(socket.emittedEvents("chat:send")).toHaveLength(1))
    socket.fire("chat:end", { session_id: "s1", status: "interrupted" })
    expect(session.getState().isStreaming).toBe(false)

    socket.flushNextAck()
    await expect(sending).resolves.toBe(true)

    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().queue.paused).toBe(true)
  })

  it.each([false, true])("追加被拒保留当前运行，期间收到终态=%s", async (ended) => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    socket.fire("chat:start", { session_id: "s1" })
    socket.ackResponses["chat:send"] = { status: "error", message: "追加被拒" }
    socket.deferAcks = true
    const sending = session.send("追加草稿", { queueWhenRunning: true })
    await vi.waitFor(() => expect(socket.emittedEvents("chat:send")).toHaveLength(1))
    if (ended) socket.fire("chat:end", { session_id: "s1", status: "interrupted" })
    socket.flushNextAck()
    await expect(sending).resolves.toBe(false)
    expect(session.getState().isStreaming).toBe(!ended)
    expect(session.getState().turns.some((turn) => turn.role === "user")).toBe(false)
    expect(session.getState().messages.at(-1)).toMatchObject({ role: "error", content: "追加被拒" })
  })

  it("运行中提交被服务端接受时保留乐观消息", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    socket.fire("chat:start", { session_id: "s1" })

    const accepted = await session.send("直接执行这条", { queueWhenRunning: true })

    expect(accepted).toBe(true)
    expect(socket.emittedEvents("chat:send")).toHaveLength(1)
    expect(
      session.getState().turns.some(
        (turn) => turn.role === "user" && turn.turn_id.startsWith("local-user-"),
      ),
    ).toBe(true)
    expect(session.getState().queue.items).toHaveLength(0)
  })

  it("system:error 置为 failed 并注入错误消息、触发 error 事件", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const onError = vi.fn()
    session.on("error", onError)

    socket.fire("chat:start", { session_id: "s1" })
    socket.fire("system:error", { message: "模型服务不可用", session_id: "s1" })

    expect(session.getState().status).toBe("failed")
    expect(session.getState().isStreaming).toBe(false)
    expect(session.getState().errorMessage).toBe("模型服务不可用")
    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "error",
      content: "模型服务不可用",
    })
    expect(onError).toHaveBeenCalledWith({ message: "模型服务不可用" })
  })

  it("system:error 的 code 贯通到 error 事件", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onError = vi.fn()
    session.on("error", onError)

    socket.fire("system:error", {
      message: "连接已中断，请重新发送。",
      code: "route_broken",
      session_id: "s1",
    })

    expect(session.getState().errorMessage).toBe("连接已中断，请重新发送。")
    expect(onError).toHaveBeenCalledWith({
      message: "连接已中断，请重新发送。",
      code: "route_broken",
    })
  })

  it("chat:send ack 失败时 error 事件带上机器可读原因", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onError = vi.fn()
    session.on("error", onError)
    socket.ackResponses["chat:send"] = {
      status: "error",
      message: "本次操作超时，请重试。",
      code: "owner_timeout",
    }

    await expect(session.send("再试一次")).resolves.toBe(false)

    expect(session.getState().messages.at(-1)).toMatchObject({
      role: "error",
      content: "本次操作超时，请重试。",
    })
    expect(onError).toHaveBeenCalledWith({
      message: "本次操作超时，请重试。",
      code: "owner_timeout",
    })
  })

  it("代理失败先发 system:error 再回同一失败 ack 时只投递一次 error", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onError = vi.fn()
    session.on("error", onError)

    socket.ackResponses["chat:send"] = {
      status: "error",
      message: "连接已中断，请重新发送。",
      code: "route_broken",
    }
    socket.beforeAck = (event, data) => {
      if (event !== "chat:send") return
      socket.fire("system:error", {
        message: "连接已中断，请重新发送。",
        code: "route_broken",
        session_id: "s1",
      })
    }
    await expect(session.send("再试一次")).resolves.toBe(false)

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith({
      message: "连接已中断，请重新发送。",
      code: "route_broken",
    })
  })

  it("后续不同原因的 ack 失败仍会投递 error", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onError = vi.fn()
    session.on("error", onError)

    socket.fire("system:error", {
      message: "连接已中断，请重新发送。",
      code: "route_broken",
      session_id: "s1",
    })
    socket.ackResponses["chat:send"] = {
      status: "error",
      message: "本次操作超时，请重试。",
      code: "owner_timeout",
    }
    await expect(session.send("再试一次")).resolves.toBe(false)

    expect(onError).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenLastCalledWith({
      message: "本次操作超时，请重试。",
      code: "owner_timeout",
    })
  })

  it("上一条残留的 system:error 不会静音后续无关的发送失败", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const onError = vi.fn()
    session.on("error", onError)

    socket.fire("system:error", {
      message: "连接已中断，请重新发送。",
      code: "route_broken",
      session_id: "s1",
    })
    expect(onError).toHaveBeenCalledTimes(1)

    session._handleChatEnd({ status: "completed" })
    socket.ackResponses["chat:send"] = {
      status: "error",
      message: "连接已中断，请重新发送。",
      code: "route_broken",
    }
    await expect(session.send("再试一次")).resolves.toBe(false)

    expect(onError).toHaveBeenCalledTimes(2)
  })

  it("subscribe 订阅者在状态变化时收到通知，dispose 后不再接收事件", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const listener = vi.fn()
    session.subscribe(listener)
    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "a1", sequence: 1, blocks: [textBlock("hi")] }),
      session_id: "s1",
    })
    expect(listener).toHaveBeenCalled()

    session.dispose()
    expect(hub.peek("s1")).toBeUndefined()
    const countAfterDispose = session.getState().messages.length
    socket.fire("turn:start", {
      ...makeTurn({ turn_id: "a2", sequence: 2, blocks: [textBlock("迟到")] }),
      session_id: "s1",
    })
    expect(session.getState().messages).toHaveLength(countAfterDispose)
    expect(
      socket
        .emittedEvents("session:unsubscribe")
        .some((e) => (e.data as { session_id?: string }).session_id === "s1"),
    ).toBe(true)
  })

  it("session:subscribe 应答 is_running=true 时校准为流式状态", async () => {
    const socket = new FakeSocket()
    socket.ackResponses["session:subscribe"] = { ok: true, is_running: true }
    const client = makeClient(socket)
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    expect(session.getState().isStreaming).toBe(true)
    expect(session.getState().status).toBe("running")
  })

  it("服务端确认空闲后清理残留的流式状态", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s1")
    socket.fire("chat:start", { session_id: "s1" })
    expect(session.getState().isStreaming).toBe(true)
    const historyCalls = vi.mocked(client.sessions.getSessionTurnsPage).mock.calls.length

    socket.fire("disconnect")
    socket.fire("connect")

    await vi.waitFor(() => {
      expect(session.getState().isStreaming).toBe(false)
      expect(vi.mocked(client.sessions.getSessionTurnsPage).mock.calls.length).toBeGreaterThan(historyCalls)
    })
  })
})

describe("SessionHub auth busy reconnect", () => {
  afterEach(() => vi.useRealTimers())

  it("按 retry_after 手动重连，并在最后会话 dispose 时取消旧 timer", async () => {
    const socket = new FakeSocket()
    const connect = vi.spyOn(socket, "connect")
    const hub = new SessionHub(makeClient(socket))
    await hub.connect("busy-session")
    expect(connect).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()

    socket.connected = false
    socket.fire("connect_error", Object.assign(new Error("busy"), {
      data: { code: "auth_busy", status: 429, retry_after: 1 },
    }))
    expect(hub.getConnection()).toBe("disconnected")
    vi.advanceTimersByTime(999)
    expect(connect).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(connect).toHaveBeenCalledTimes(2)

    socket.connected = false
    socket.fire("connect_error", Object.assign(new Error("busy"), {
      data: { code: "auth_busy", status: 429, retry_after: 1 },
    }))
    hub.disposeAll()
    vi.runAllTimers()
    expect(connect).toHaveBeenCalledTimes(2)
  })
})

describe("socket 实例被替换（setBaseUrl）", () => {
  it("换 socket 后重绑监听，事件不会静默丢弃", async () => {
    const oldSocket = new FakeSocket()
    let current: FakeSocket = oldSocket
    const client = {
      options: { baseUrl: "http://test.local" },
      requestCommand: BladeClient.prototype.requestCommand,
      socket: () => current,
      sessions: {
        getSessionTurnsPage: vi.fn(async () => projectedPage([])),
      },
    } as unknown as BladeClient
    const hub = new SessionHub(client)

    const session = await hub.connect("s1")
    oldSocket.fire("connect")

    const newSocket = new FakeSocket()
    current = newSocket
    hub._handleSocketReplaced()
    newSocket.fire("connect")

    newSocket.fire("turn:start", {
      ...makeTurn({
        turn_id: "t1",
        sequence: 1,
        role: "assistant",
        status: "completed",
        blocks: [textBlock("换地址后仍然收得到")],
      }),
      session_id: "s1",
    })
    await sleep(0)

    const texts = session.getState().messages.map((m) => m.content)
    expect(texts).toContain("换地址后仍然收得到")
  })
})

describe("历史里的指令补投", () => {
  it("重开会话时，历史里的 tool_bridge 指令要能恢复", async () => {
    const socket = new FakeSocket()
    const history = [
      makeTurn({
        turn_id: "t1",
        sequence: 1,
        role: "assistant",
        status: "completed",
        blocks: [
          { type: "tool_bridge", tool_call_id: "tc1", content: { action: "map.highlight", payload: { cityIds: ["bj"] } } },
        ],
      }),
    ]
    const client = makeClient(socket, { s1: history })
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const received: unknown[] = []
    session.onCommand("map.highlight", (payload) => received.push(payload))
    await sleep(0)

    expect(received).toEqual([{ cityIds: ["bj"] }])
  })

  it("同一条历史指令不会因反复补数而重复投递", async () => {
    const socket = new FakeSocket()
    const history = [
      makeTurn({
        turn_id: "t1",
        sequence: 1,
        role: "assistant",
        status: "completed",
        blocks: [
          { type: "tool_bridge", tool_call_id: "tc1", content: { action: "map.highlight", payload: { cityIds: ["bj"] } } },
        ],
      }),
    ]
    const client = makeClient(socket, { s1: history })
    const hub = new SessionHub(client)
    const session = await hub.connect("s1")

    const received: unknown[] = []
    session.onCommand("map.highlight", (payload) => received.push(payload))
    await sleep(0)

    socket.fire("chat:end", { session_id: "s1", status: "completed" })
    await sleep(10)

    expect(received).toHaveLength(1)
  })
})


describe("topic asset message scope", () => {
  it("sends explicit refs and projects optimistic, streaming and history pills without inheriting them", async () => {
    const socket = new FakeSocket()
    const refs = [{ topic_id: "g1", path: "reports/a.md" }]
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect("s-topic")
    await session.send("@reports/a.md summarize", { topicAssetRefs: refs })
    expect(socket.emittedEvents("chat:send").at(-1)?.data).toMatchObject({ topic_asset_refs: refs })
    expect(session.getState().messages.at(-1)?.topic_asset_refs).toEqual(refs)
    socket.fire("turn:events", { session_id: "s-topic", events: [{ type: "user:message", payload: { entry_id: "u-topic", content: "@reports/a.md summarize", topic_asset_refs: refs } }] })
    expect(session.getState().messages.at(-1)?.topic_asset_refs).toEqual(refs)
    socket.fire("chat:end", { session_id: "s-topic", status: "completed" })
    await session.send("next message")
    expect(socket.emittedEvents("chat:send").at(-1)?.data).toMatchObject({ message: "next message", topic_asset_refs: undefined })
    const historyClient = makeClient(new FakeSocket(), { "s-history": [makeTurn({ turn_id: "u-history", role: "user", blocks: [textBlock("summarize")], topic_asset_refs: refs })] })
    const history = await new SessionHub(historyClient).connect("s-history")
    expect(history.getState().messages[0]?.topic_asset_refs).toEqual(refs)
  })

  it("resends the original structured refs through replay mismatch decisions", async () => {
    const socket = new FakeSocket()
    const session = await new SessionHub(makeClient(socket)).connect("s1")
    const refs = [{ topic_id: "g1", path: "a.txt" }]
    session.on("replayMismatch", ({ respond }) => respond("keep_replay"))
    await session.send("@a.txt inspect", { topicAssetRefs: refs })
    socket.fire("replay:input_mismatch", { session_id: "s1", actual_message: "@a.txt inspect", expected_message: "old" })
    await Promise.resolve()
    expect(socket.emittedEvents("chat:send").at(-1)?.data).toMatchObject({ topic_asset_refs: refs, replay_decision: "keep_replay" })
  })

  it.each(['terminal', 'retract', 'failure'])("coalesces terminal replay reads and retains a newer %s during the read", async (invalidation) => {
    const socket = new FakeSocket()
    const old = makeTurn({ turn_id: 'old', sequence: 1, blocks: [textBlock('old')] })
    const latest = makeTurn({ turn_id: 'new', sequence: 2, blocks: [textBlock('new terminal')] })
    const client = makeClient(socket, { s1: [old] })
    const session = await new SessionHub(client).connect('s1')
    let release!: () => void
    let reject!: (error: Error) => void
    const gate = new Promise<void>((resolve, fail) => { release = resolve; reject = fail })
    let page = [old]
    let reads = 0
    vi.mocked(client.sessions.getSessionTurnsPage).mockImplementation(async () => {
      const captured = page
      if (++reads === 1) await gate
      return projectedPage(captured)
    })
    const terminal = (seq: number) => socket.fire('turn:events', {
      session_id: 's1', replayed: true,
      events: [{ type: 'log:record', log_seq: seq, payload: { kind: 'run_end', events: [
        { type: 'chat:end', payload: { status: 'completed', run_id: `run-${seq}` } },
      ] } }],
    })
    terminal(100)
    await vi.waitFor(() => expect(reads).toBe(1))
    for (let seq = 101; seq <= 120; seq++) terminal(seq)
    expect(reads).toBe(1)
    page = [latest]
    if (invalidation === 'retract') socket.fire('turn:events', {
      session_id: 's1', replayed: true, events: [{ type: 'log:retract', payload: {} }],
    })
    if (invalidation === 'failure') reject(new Error('first read failed'))
    else release()
    await vi.waitFor(() => expect(session.getState().turns.map(turn => turn.turn_id)).toEqual(['new']))
    expect(reads).toBeLessThanOrEqual(invalidation === 'retract' ? 3 : 2)
    // A failed ordinary refresh must not retain a rejected single-flight task.
    const beforeFailure = vi.mocked(client.sessions.getSessionTurnsPage).mock.calls.length
    vi.mocked(client.sessions.getSessionTurnsPage).mockRejectedValueOnce(new Error('offline'))
    terminal(121)
    await vi.waitFor(() => expect(client.sessions.getSessionTurnsPage).toHaveBeenCalledTimes(beforeFailure + 1))
    const recovered = makeTurn({ turn_id: 'recovered', sequence: 3, blocks: [textBlock('recovered')] })
    page = [recovered]
    terminal(122)
    await vi.waitFor(() => expect(session.getState().turns.map(turn => turn.turn_id)).toEqual(['recovered']))
    session.dispose()
  })

  it("subscribes from the REST sealed cursor while preserving initial retract repair and subsequent delivery", async () => {
    const socket = new FakeSocket()
    const old = makeTurn({ turn_id: 'old', sequence: 1, blocks: [textBlock('old')] })
    const latest = makeTurn({ turn_id: 'new', sequence: 2, blocks: [textBlock('new')] })
    const client = makeClient(socket, { s1: [old] })
    vi.mocked(client.sessions.getSessionTurnsPage)
      .mockResolvedValueOnce({ ...projectedPage([old]), logCursor: { afterLogSeq: 100, epoch: 2 } })
      .mockResolvedValue({ ...projectedPage([old, latest]), logCursor: { afterLogSeq: 100, epoch: 2 } })
    let subscriptions = 0
    socket.beforeAck = (event, payload) => {
      if (event !== 'session:subscribe') return
      subscriptions += 1
      expect(payload).toMatchObject({ after_log_seq: subscriptions === 1 ? 100 : 101 })
      socket.fire('turn:events', { session_id: 's1', replayed: true, events: [
        { type: 'log:retract', payload: {} },
        { type: 'log:record', log_seq: 101, payload: { kind: 'step_end', events: [
          { type: 'turn:snapshot', payload: { turn: latest } },
        ] } },
      ] })
    }
    const session = await new SessionHub(client).connect('s1')
    await vi.waitFor(() => expect(session.getState().turns.map(turn => turn.turn_id)).toEqual(['old', 'new']))
    expect(client.sessions.getSessionTurnsPage).toHaveBeenCalledTimes(2)
    await session._rejoinAfterReconnect()
    // A REST page received on reconnect never moves the accepted cursor back.
    expect(socket.emittedEvents('session:subscribe').at(-1)?.data).toMatchObject({ after_log_seq: 101 })
    const next = makeTurn({ turn_id: 'next', sequence: 3, blocks: [textBlock('next')] })
    socket.fire('turn:events', { session_id: 's1', events: [
      { type: 'log:record', log_seq: 102, payload: { kind: 'step_end', events: [{ type: 'turn:snapshot', payload: { turn: next } }] } },
    ] })
    expect(session.getState().turns.some(turn => turn.turn_id === 'next')).toBe(true)
    session.dispose()
  })

  it("dispose releases a coalesced replay repair even if the HTTP peer never responds", async () => {
    const socket = new FakeSocket()
    const client = makeClient(socket)
    const session = await new SessionHub(client).connect('s1')
    vi.mocked(client.sessions.getSessionTurnsPage).mockImplementation(() => new Promise(() => undefined))
    const refresh = (session as unknown as { refreshAuthoritativeHistory(options: object, replayed: boolean): Promise<boolean> }).refreshAuthoritativeHistory({}, true)
    await vi.waitFor(() => expect(client.sessions.getSessionTurnsPage).toHaveBeenCalledTimes(2))
    session.dispose()
    expect(await refresh).toBe(false)
  })

  it("recovers the terminal execution and structured result after cursor bootstrap independently of paging", async () => {
    const socket = new FakeSocket()
    const page = makeTurn({ turn_id: 'last-page', sequence: 900, blocks: [textBlock('last page only')] })
    const client = makeClient(socket, { s1: [page] })
    vi.mocked(client.sessions.getSessionTurnsPage).mockResolvedValue({ ...projectedPage([page]), logCursor: { afterLogSeq: 99, epoch: 2 } })
    socket.beforeAck = (event, payload) => {
      if (event !== 'session:subscribe') return
      expect(payload).toMatchObject({ after_log_seq: 99 })
      socket.fire('turn:events', { session_id: 's1', replayed: true, events: [
        { type: 'log:retract', payload: {} },
        { type: 'log:record', log_seq: 100, payload: { kind: 'run_end', events: [
          { type: 'chat:end', payload: { status: 'completed', chat_run_id: 'exact-terminal', result: { result: 'delivered', err_msg: '' } } },
        ] } },
      ] })
    }
    const session = await new SessionHub(client).connect('s1')
    await vi.waitFor(() => expect(session.getState().lastRun).toEqual({
      runId: 'exact-terminal', status: 'completed', result: { result: 'delivered', err_msg: '' },
    }))
    expect(session.getState().turns.map(turn => turn.turn_id)).toEqual(['last-page'])
    session.dispose()
  })

})
