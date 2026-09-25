// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 回归防线：「+」菜单里的「创建后台任务」派发一个 window 事件，接住它的弹层宿主
// 曾经只挂在 AppShell 上，于是软件工厂的项目对话页（/p/:projectId/chat/:sessionId）
// 点了菜单什么都不发生、也不报错。派发方是 CenterPanel，宿主就得跟着它走。

const sessionState = vi.hoisted(() => {
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as typeof window.matchMedia
  }
  return {
    activeSessionId: "session-1" as string | null,
    sessions: [{ id: "session-1", viewer_role: "owner" }] as Array<{
      id: string
      viewer_role: string
    }>,
  }
})

const chatViewProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
const hostProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

vi.mock("@/agent", () => ({
  compactSession: vi.fn(),
  useSessionState: (_sessionId: string | null, selector: (state: Record<string, unknown>) => unknown) =>
    selector({ activeCompaction: null, isStreaming: false }),
  useRuntimeFeaturesStore: (selector: (state: { publicSharingEnabled: boolean }) => unknown) =>
    selector({ publicSharingEnabled: false }),
  useSessionDetail: (sessionId: string | null) => sessionState.sessions.find((session) => session.id === sessionId),
  useSessionStore: (selector: (state: typeof sessionState) => unknown) => selector(sessionState),
}))

vi.mock("@/agent/chat-host/ChatView", () => ({
  ChatView: (props: Record<string, unknown>) => {
    chatViewProps.current = props
    return <div data-testid="chat-view" />
  },
}))

vi.mock("../src/components/session/useResyncSessionSkills", () => ({
  useResyncSessionSkills: () => ({ isResyncing: false, resync: vi.fn() }),
}))

vi.mock("../src/components/layout/SessionTaskCreateHost", () => ({
  SessionTaskCreateHost: (props: Record<string, unknown>) => {
    hostProps.current = props
    return <div data-testid="session-task-create-host" />
  },
}))

const { CenterPanel } = await import("../src/components/layout/CenterPanel")

describe("CenterPanel 的后台任务创建入口", () => {
  beforeEach(() => {
    chatViewProps.current = null
    hostProps.current = null
    sessionState.activeSessionId = "session-1"
    sessionState.sessions = [{ id: "session-1", viewer_role: "owner" }]
  })

  it("菜单项和承接弹层的宿主一起出现", () => {
    renderToStaticMarkup(<CenterPanel />)
    expect(chatViewProps.current?.canCreateBoardTask).toBe(true)
    expect(hostProps.current?.sessionId).toBe("session-1")
  })

  // 项目对话页是把 sessionId 直接传进来的，store 里的活跃会话可能是别的会话；
  // 宿主按 sessionId 过滤事件，两边对不上就永远不弹。
  it("调用方指定会话时，宿主跟着那个会话走", () => {
    sessionState.activeSessionId = "other-session"
    sessionState.sessions = [
      { id: "other-session", viewer_role: "owner" },
      { id: "session-1", viewer_role: "owner" },
    ]
    renderToStaticMarkup(<CenterPanel sessionId="session-1" />)
    expect(hostProps.current?.sessionId).toBe("session-1")

    const events: Array<{ commandId?: string; sessionId?: string }> = []
    const onEvent = (event: Event) => {
      events.push((event as CustomEvent<{ commandId?: string; sessionId?: string }>).detail)
    }
    window.addEventListener("blade:session-action", onEvent)
    try {
      ;(chatViewProps.current?.onCommand as (commandId: string) => void)("create_board_task")
    } finally {
      window.removeEventListener("blade:session-action", onEvent)
    }
    expect(events).toEqual([{ commandId: "create_board_task", sessionId: "session-1" }])
  })
})
