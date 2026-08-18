// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionInfo } from "../schemas/session"

vi.hoisted(() => {
  // session-store 间接拉到 ui-store 的系统主题监听，jsdom 默认没有
  // matchMedia；这段要在任何 import 解析之前跑。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub，不需要完整类型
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

import { useSessionStore } from "./session-store"

function session(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    id: "sess-1",
    intent: "",
    status: "created",
    created_at: "2026-08-18T00:00:00Z",
    updated_at: "2026-08-18T00:00:00Z",
    ...overrides,
  }
}

describe("updateSessionStatus", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [session({})] })
  })

  it("状态变化时让侧栏的 React Query 缓存失效——否则 running/waiting_for_input/completed 图标要等到别的操作顺带刷新侧栏才会出现", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "running")

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
    expect(useSessionStore.getState().sessions[0].status).toBe("running")
  })

  it("每次状态变化都失效，等待输入/结束态也不例外", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().updateSessionStatus("sess-1", "waiting_for_input")
    useSessionStore.getState().updateSessionStatus("sess-1", "completed")

    expect(invalidateSpy).toHaveBeenCalledTimes(2)
  })
})

describe("registerCreatedSession", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [] })
  })

  it("在共享的注册路径里统一失效侧栏缓存，任何创建会话的入口都不需要各自记得调用——见 PR #1769 review 意见：Software Factory / Solution builder 等入口曾经漏掉手动加的调用", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().registerCreatedSession(session({ id: "sess-new" }))

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("fresh=false（恢复已存在的会话）不触发失效——服务端列表里本来就有，不用多打一次请求", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore
      .getState()
      .registerCreatedSession(session({ id: "sess-existing" }), "executing", { fresh: false })

    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

describe("upsertSession", () => {
  let queryClient: QueryClient

  beforeEach(() => {
    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    useSessionStore.setState({ sessions: [] })
  })

  it("本地第一次见到这个 session 时失效——SolutionShell 等布局只调用 upsertSession（不走 registerCreatedSession），漏了这条路径会让新会话同样不实时出现在侧栏（见 PR #1772 review 意见）", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().upsertSession(session({ id: "sess-new" }))

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("已经在本地 sessions 里的会话再次 upsert（刷新 detail）不重复失效——避免用户反复打开同一个已有会话时频繁多打请求", () => {
    useSessionStore.setState({ sessions: [session({ id: "sess-existing" })] })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    useSessionStore.getState().upsertSession(session({ id: "sess-existing", intent: "更新后的标题" }))

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions[0].intent).toBe("更新后的标题")
  })
})
