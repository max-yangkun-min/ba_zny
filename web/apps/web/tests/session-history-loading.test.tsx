import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const getSession = vi.fn()
const getSessionTasks = vi.fn()
const getSessionTurns = vi.fn()

vi.mock("../src/agent/api/sessions", () => ({
  getSession: (...args: unknown[]) => getSession(...args),
  getSessionTasks: (...args: unknown[]) => getSessionTasks(...args),
  getSessionTurnsPage: (...args: unknown[]) =>
    Promise.resolve(getSessionTurns(...args)).then((result) =>
      Array.isArray(result)
        ? { turns: result, nextBefore: null, currentMode: "executing" }
        : result,
    ),
}))

const { recordLiveTurnRevision, sessionHistoryQueryKey, useSessionStore } = await import(
  "../src/agent/stores/session-store"
)
const { useChatStore } = await import("../src/agent/stores/chat-store")
const { useIsSessionHistoryLoading } = await import("../src/agent/hooks/use-session-history")

const SESSION_ID = "history-loading-session"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function turnFixture(turnId: string) {
  return {
    id: turnId,
    sequence: 1,
    turn_id: turnId,
    loop_id: "root",
    role: "user",
    status: "completed",
    blocks: [],
    tool_calls: [],
  }
}

function queryClient() {
  return (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
}

function isLoading() {
  return (queryClient()?.isFetching({ queryKey: sessionHistoryQueryKey(SESSION_ID) }) ?? 0) > 0
}

/** hook 只在 React 里能读，用一次静态渲染把它的返回值取出来。 */
function readHookValue() {
  function Probe() {
    return <>{String(useIsSessionHistoryLoading(SESSION_ID))}</>
  }
  const client = queryClient()
  if (!client) throw new Error("测试没有准备 QueryClient")
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
  useSessionStore.getState().reset()
  useChatStore.getState().clearMessages(SESSION_ID)
  getSession.mockReturnValue(new Promise(() => {}))
  getSessionTasks.mockResolvedValue([])
  getSessionTurns.mockReset()
})

describe("打开历史会话时的加载态", () => {
  it("历史返回前是加载中，返回后结束", async () => {
    const turns = deferred<unknown[]>()
    getSessionTurns.mockReturnValue(turns.promise)

    useSessionStore.getState().setActiveSession(SESSION_ID)
    expect(isLoading()).toBe(true)

    turns.resolve([])
    await vi.waitFor(() => {
      expect(isLoading()).toBe(false)
    })
  })

  it("历史加载失败也会结束加载态", async () => {
    const turns = deferred<unknown[]>()
    getSessionTurns.mockReturnValue(turns.promise)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

    useSessionStore.getState().setActiveSession(SESSION_ID)
    turns.reject(new Error("boom"))

    await vi.waitFor(() => {
      expect(isLoading()).toBe(false)
    })
    consoleError.mockRestore()
  })

  it("同一会话被多处同时打开时只发一次请求", async () => {
    // Factory V3 的 ChatPanel 和 SessionPreview 会各调一次；路由和 socket 重连
    // 也可能撞在一起。它们要拿到同一份结果，不该各拉一次昂贵的历史。
    const turns = deferred<unknown[]>()
    getSessionTurns.mockReturnValue(turns.promise)

    useSessionStore.getState().setActiveSession(SESSION_ID)
    useSessionStore.getState().setActiveSession(SESSION_ID)

    expect(getSessionTurns).toHaveBeenCalledTimes(1)

    turns.resolve([turnFixture("turn-1")])
    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]).toHaveLength(1)
    })
  })

  it("rewind 后重新加载会作废在途的旧请求，不把过期历史灌回去", async () => {
    // rewind / checkout 改写历史后会立刻重新加载：此时上一次请求可能还在飞，
    // 它带回来的是改写前的消息，不能覆盖新结果。
    const stale = deferred<unknown[]>()
    getSessionTurns.mockReturnValueOnce(stale.promise)
    useSessionStore.getState().setActiveSession(SESSION_ID)

    getSessionTurns.mockResolvedValueOnce([turnFixture("after-rewind")])
    useSessionStore.getState().reloadSessionHistory(SESSION_ID)

    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]).toHaveLength(1)
    })
    stale.resolve([turnFixture("before-rewind"), turnFixture("before-rewind-2")])

    await vi.waitFor(() => {
      expect(isLoading()).toBe(false)
    })
    const turns = useChatStore.getState().turns[SESSION_ID]
    expect(turns).toHaveLength(1)
    expect(turns?.[0]?.turn_id).toBe("after-rewind")
  })

  it("历史落进 chat-store 后由实时通道接管，不留在 query 缓存里", async () => {
    getSessionTurns.mockResolvedValue([turnFixture("turn-1")])

    useSessionStore.getState().setActiveSession(SESSION_ID)

    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]).toHaveLength(1)
    })
    expect(
      queryClient()?.getQueryCache().findAll({ queryKey: sessionHistoryQueryKey(SESSION_ID) }),
    ).toHaveLength(0)
  })

  it("recent page 安装后按稳定游标向前加载", async () => {
    getSessionTurns.mockResolvedValueOnce({
      turns: [
        { ...turnFixture("turn-3"), sequence: 3 },
        { ...turnFixture("turn-4"), sequence: 4 },
      ],
      nextBefore: "turn-3",
      currentMode: "planning",
    })
    useSessionStore.getState().setActiveSession(SESSION_ID)
    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]).toHaveLength(2)
    })
    expect(useSessionStore.getState().modes[SESSION_ID]).toBe("planning")

    getSessionTurns.mockResolvedValueOnce({
      turns: [
        { ...turnFixture("turn-1"), sequence: 1 },
        { ...turnFixture("turn-2"), sequence: 2 },
      ],
      nextBefore: null,
      currentMode: "planning",
    })
    const beforeCommit = vi.fn()
    await useSessionStore.getState().loadOlderHistory(SESSION_ID, { beforeCommit })

    expect(beforeCommit).toHaveBeenCalledOnce()
    expect(getSessionTurns).toHaveBeenLastCalledWith(SESSION_ID, { before: "turn-3" })
    expect(useChatStore.getState().turns[SESSION_ID]?.map((turn) => turn.turn_id)).toEqual([
      "turn-1", "turn-2", "turn-3", "turn-4",
    ])
    expect(useSessionStore.getState().historyNextBefore[SESSION_ID]).toBeNull()
  })

  it("后发权威刷新失败时保留前一个成功窗口", async () => {
    getSessionTurns.mockResolvedValueOnce([turnFixture("initial")])
    useSessionStore.getState().setActiveSession(SESSION_ID)
    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]?.[0]?.turn_id).toBe("initial")
    })

    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const firstRefresh = useSessionStore.getState().refreshSessionHistory(SESSION_ID, async () => ({
      page: await first.promise as never,
      tasks: null,
    }))
    const secondRefresh = useSessionStore.getState().refreshSessionHistory(SESSION_ID, async () => ({
      page: await second.promise as never,
      tasks: null,
    }))
    first.resolve({ turns: [turnFixture("first-success")], nextBefore: null, currentMode: "executing" })
    await firstRefresh
    second.reject(new Error("later failed"))
    await expect(secondRefresh).rejects.toThrow("later failed")

    expect(useChatStore.getState().turns[SESSION_ID]?.[0]?.turn_id).toBe("first-success")
  })

  it("排队等待期间到达的 live turn 不会被旧快照覆盖", async () => {
    getSessionTurns.mockResolvedValueOnce([turnFixture("initial")])
    useSessionStore.getState().setActiveSession(SESSION_ID)
    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]?.[0]?.turn_id).toBe("initial")
    })

    const blocker = deferred<unknown>()
    const staleSnapshot = deferred<unknown>()
    const firstRefresh = useSessionStore.getState().refreshSessionHistory(SESSION_ID, async () => ({
      page: await blocker.promise as never,
      tasks: null,
    }))
    const secondRefresh = useSessionStore.getState().refreshSessionHistory(SESSION_ID, async () => ({
      page: await staleSnapshot.promise as never,
      tasks: null,
    }))
    const live = { ...turnFixture("live-turn"), sequence: 20, status: "completed" }
    recordLiveTurnRevision(SESSION_ID, "live-turn")
    useChatStore.getState().upsertTurn(SESSION_ID, live as never)

    blocker.resolve({ turns: [], nextBefore: null, currentMode: "executing" })
    await firstRefresh
    staleSnapshot.resolve({
      turns: [{ ...turnFixture("live-turn"), sequence: 10, status: "streaming" }],
      nextBefore: null,
      currentMode: "executing",
    })
    await secondRefresh

    expect(useChatStore.getState().turns[SESSION_ID]?.[0]).toMatchObject({
      turn_id: "live-turn",
      status: "completed",
    })
  })

  it("reset 后旧身份的在途历史不能重新写回", async () => {
    const stale = deferred<unknown[]>()
    getSessionTurns.mockReturnValue(stale.promise)
    useSessionStore.getState().setActiveSession(SESSION_ID)

    useSessionStore.getState().reset()
    stale.resolve([turnFixture("old-user-turn")])
    await Promise.resolve()
    await Promise.resolve()

    expect(useChatStore.getState().turns[SESSION_ID]).toBeUndefined()
    expect(useSessionStore.getState().activeSessionId).toBeNull()
  })

  it("游标失效后清空旧窗口并恢复最新权威页", async () => {
    getSessionTurns
      .mockResolvedValueOnce({
        turns: [turnFixture("old-window")],
        nextBefore: "old-window",
        currentMode: "executing",
      })
      .mockRejectedValueOnce(
        new BladeApiError(new Response(null, { status: 409 }), "cursor_invalid"),
      )
      .mockResolvedValueOnce({
        turns: [turnFixture("latest-window")],
        nextBefore: null,
        currentMode: "executing",
      })
    useSessionStore.getState().setActiveSession(SESSION_ID)
    await vi.waitFor(() => {
      expect(useSessionStore.getState().historyNextBefore[SESSION_ID]).toBe("old-window")
    })

    await useSessionStore.getState().loadOlderHistory(SESSION_ID)
    await vi.waitFor(() => {
      expect(useChatStore.getState().turns[SESSION_ID]?.[0]?.turn_id).toBe("latest-window")
    })
    expect(useSessionStore.getState().historyNextBefore[SESSION_ID]).toBeNull()
  })
})

describe("useIsSessionHistoryLoading", () => {
  it("打开已有会话时报告加载中", async () => {
    const turns = deferred<unknown[]>()
    getSessionTurns.mockReturnValue(turns.promise)

    useSessionStore.getState().setActiveSession(SESSION_ID)
    expect(readHookValue()).toBe("true")

    turns.resolve([])
    await vi.waitFor(() => {
      expect(isLoading()).toBe(false)
    })
    expect(readHookValue()).toBe("false")
  })

  it("直接打开 URL 时从服务端读到的既有会话，照常报告加载中", () => {
    getSessionTurns.mockReturnValue(new Promise(() => {}))
    // ChatRouteBridge / GisPage 走的路径：会话列表还没加载，先取 detail 再注册
    useSessionStore.getState().registerCreatedSession(
      {
        id: SESSION_ID,
        intent: "历史会话",
        status: "completed",
        created_at: "2026-08-04T00:00:00Z",
        updated_at: "2026-08-04T00:00:00Z",
      } as never,
      undefined,
      { fresh: false },
    )

    useSessionStore.getState().setActiveSession(SESSION_ID)

    expect(readHookValue()).toBe("true")
  })

  it("刚创建的会话没有历史可等，不报告加载中", () => {
    getSessionTurns.mockReturnValue(new Promise(() => {}))
    useSessionStore.getState().registerCreatedSession({
      id: SESSION_ID,
      intent: "新会话",
      status: "idle",
      created_at: "2026-08-04T00:00:00Z",
      updated_at: "2026-08-04T00:00:00Z",
    } as never)

    useSessionStore.getState().setActiveSession(SESSION_ID)

    expect(isLoading()).toBe(true)
    expect(readHookValue()).toBe("false")
  })
})
