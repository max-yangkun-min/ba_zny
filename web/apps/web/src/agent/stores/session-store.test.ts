// @vitest-environment jsdom

import type { AgentSession } from "@blade-hq/agent-client"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  // session-store 间接拉到 ui-store 的系统主题监听，jsdom 默认没有 matchMedia。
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

import { sessionRegistry } from "../runtime/session-registry"
import { useSessionStore } from "./session-store"
import { useUiStore } from "./ui-store"

/** 登记表里的会话实例；静态登记不经过 Hub，切换会话时不会去连 socket。 */
function registerSession(sessionId: string) {
  const cancelPendingLocate = vi.fn()
  sessionRegistry.registerStatic(sessionId, {
    sessionId,
    cancelPendingLocate,
    getState: () => ({ mode: null }),
  } as unknown as AgentSession)
  return cancelPendingLocate
}

afterEach(() => {
  for (const id of ["switch-old", "switch-new", "switch-a", "switch-b"]) sessionRegistry.unregisterStatic(id)
  useSessionStore.setState({ activeSessionId: null, modeOverrides: {} })
})

describe("切换会话", () => {
  it("保留路由先行指定给目标会话的浏览器选择", () => {
    registerSession("switch-old")
    registerSession("switch-new")
    useSessionStore.setState({ activeSessionId: "switch-old" })
    useUiStore.setState({ browserSelectedSessionId: "switch-new" })

    useSessionStore.getState().setActiveSession("switch-new")

    expect(useUiStore.getState().browserSelectedSessionId).toBe("switch-new")
    expect(useSessionStore.getState().activeSessionId).toBe("switch-new")
  })

  it("切走时会中止上一个会话在途的定位，切回来不必排在它后面", () => {
    const cancelA = registerSession("switch-a")
    registerSession("switch-b")
    useSessionStore.setState({ activeSessionId: "switch-a" })
    useUiStore.setState({ browserSelectedSessionId: "switch-a" })

    useSessionStore.getState().setActiveSession("switch-b")

    expect(cancelA).toHaveBeenCalledOnce()
    expect(useUiStore.getState().browserSelectedSessionId).toBeNull()
  })
})
