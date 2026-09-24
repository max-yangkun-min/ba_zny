// @vitest-environment jsdom

import { type BladeClient, SessionHub } from "@blade-hq/agent-client/internal"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // 副作用模块间接拉到 ui-store 的系统主题监听，jsdom 默认没有 matchMedia。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

import { sessionRegistry } from "./session-registry"
import { useAgentSession, useIsSessionHistoryLoading } from "./use-agent-session"

/** 真实 SessionHub + 假 socket / REST：历史请求可以手动放行。 */
function fakeClient() {
  const emitted: Array<{ event: string; data: unknown }> = []
  const socket = {
    connected: true,
    active: false,
    io: { on: () => undefined },
    on: () => undefined,
    emit: (event: string, data: unknown) => emitted.push({ event, data }),
    timeout: () => ({
      emit: (_event: string, _data: unknown, callback: (error: null, response: unknown) => void) =>
        queueMicrotask(() => callback(null, { ok: true, is_running: false })),
    }),
    connect: () => undefined,
    disconnect: () => undefined,
  }
  const pendingHistory: Array<() => void> = []
  const getSessionTurnsPage = vi.fn(
    () =>
      new Promise((resolve) => {
        pendingHistory.push(() => resolve({ turns: [], nextBefore: null, currentMode: "executing" }))
      }),
  )
  const client = {
    options: { baseUrl: "http://test.local" },
    socket: () => socket,
    requestCommand: (event: string, data: unknown) =>
      new Promise((resolve) => socket.timeout().emit(event, data, (_error, response) => resolve(response))),
    sessions: {
      getSessionTurnsPage,
      getSessionTurnCommands: async () => [],
      getSession: async () => ({}),
    },
  } as unknown as BladeClient
  ;(client as { hub: SessionHub }).hub = new SessionHub(client)
  return { client, emitted, getSessionTurnsPage, releaseHistory: () => { for (const run of pendingHistory.splice(0)) run() } }
}

async function settle() {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  sessionRegistry.reset()
})

function renderLoading(sessionId: string) {
  const values: boolean[] = []
  function Probe() {
    values.push(useIsSessionHistoryLoading(sessionId))
    return null
  }
  const root = createRoot(document.createElement("div"))
  act(() => root.render(<Probe />))
  return { values, root }
}

describe("会话登记表", () => {
  it("同一会话被多处同时打开时只发一次历史请求；返回前是加载中，返回后结束", async () => {
    const { client, getSessionTurnsPage, releaseHistory } = fakeClient()
    sessionRegistry.attach(client)
    const releaseA = sessionRegistry.acquire("open-1", { delayRelease: false })
    const releaseB = sessionRegistry.acquire("open-1", { delayRelease: false })
    const { values, root } = renderLoading("open-1")
    await act(async () => {
      await settle()
    })

    expect(getSessionTurnsPage).toHaveBeenCalledTimes(1)
    expect(values.at(-1)).toBe(true)

    await act(async () => {
      releaseHistory()
      await settle()
    })
    expect(values.at(-1)).toBe(false)
    act(() => root.unmount())
    releaseA()
    releaseB()
  })

  it("刚创建的会话没有历史可等，不报告加载中；开场白资格不随加载完成丢失，且只能领取一次", async () => {
    const { client, releaseHistory } = fakeClient()
    sessionRegistry.attach(client)
    sessionRegistry.markFresh("fresh-1")
    const release = sessionRegistry.acquire("fresh-1", { delayRelease: false })
    const { values, root } = renderLoading("fresh-1")
    expect(values.at(-1)).toBe(false)
    expect(sessionRegistry.isFresh("fresh-1")).toBe(true)
    await act(async () => {
      await settle()
      releaseHistory()
      await settle()
    })
    // 加载态标记随第一次加载清掉；开场白资格与加载先后无关，只能被领取一次
    expect(sessionRegistry.isFresh("fresh-1")).toBe(false)
    expect(sessionRegistry.hasAutoStart("fresh-1")).toBe(true)
    expect(sessionRegistry.consumeAutoStart("fresh-1")).toBe(true)
    expect(sessionRegistry.consumeAutoStart("fresh-1")).toBe(false)
    act(() => root.unmount())
    release()
  })

  it("保留区只留最近 3 个会话，挤出去的改为状态订阅，切回保留区内的会话不重拉历史", async () => {
    const { client, emitted, getSessionTurnsPage, releaseHistory } = fakeClient()
    sessionRegistry.attach(client)
    for (const id of ["r1", "r2", "r3"]) sessionRegistry.retain(id)
    await act(async () => {
      releaseHistory()
      await settle()
    })
    expect(getSessionTurnsPage).toHaveBeenCalledTimes(3)

    sessionRegistry.retain("r1")
    expect(getSessionTurnsPage).toHaveBeenCalledTimes(3)

    sessionRegistry.retain("r4")
    await act(async () => {
      releaseHistory()
      await settle()
    })
    // 最久没用的 r2 被挤出：退订完整房间、改订状态
    expect(emitted).toContainEqual({ event: "session:unsubscribe", data: { session_id: "r2" } })
    expect(emitted).toContainEqual({ event: "session:subscribe", data: { session_id: "r2", mode: "status" } })
    expect(sessionRegistry.get("r2")).toBeUndefined()
    expect(sessionRegistry.get("r1")).toBeDefined()
  })

  it("换身份 / 换后端后登记表作废旧实例，挂着的界面重新持有一个可用的会话", async () => {
    const { client, getSessionTurnsPage, releaseHistory } = fakeClient()
    sessionRegistry.attach(client)
    const seen: Array<unknown> = []
    function Probe() {
      seen.push(useAgentSession("reset-1").session)
      return null
    }
    const root = createRoot(document.createElement("div"))
    act(() => root.render(<Probe />))
    await act(async () => {
      await settle()
      releaseHistory()
      await settle()
    })
    const first = sessionRegistry.get("reset-1")
    expect(first).toBeDefined()

    await act(async () => {
      client.hub.disposeAll()
      sessionRegistry.reset()
      await settle()
      releaseHistory()
      await settle()
    })

    const second = sessionRegistry.get("reset-1")
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    expect(second?.isDisposed).toBe(false)
    expect(seen.at(-1)).toBe(second)
    expect(getSessionTurnsPage).toHaveBeenCalledTimes(2)
    act(() => root.unmount())
  })

  it("进入会话失败时交给宿主处理（会话已删除 / 无权访问时由宿主移出并离开路由）", async () => {
    const { client, getSessionTurnsPage } = fakeClient()
    getSessionTurnsPage.mockImplementationOnce(() => Promise.reject(Object.assign(new Error("API 404"), { status: 404 })))
    sessionRegistry.attach(client)
    const failures: string[] = []
    sessionRegistry.onBootstrapError((sessionId) => failures.push(sessionId))
    const release = sessionRegistry.acquire("gone-1", { delayRelease: false })
    await settle()
    expect(failures).toEqual(["gone-1"])
    expect(sessionRegistry.getEntry("gone-1")?.error).toBeInstanceOf(Error)
    sessionRegistry.onBootstrapError(null)
    release()
  })
})
