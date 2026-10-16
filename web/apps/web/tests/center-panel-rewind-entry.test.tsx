import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"


type TestSession = {
  id: string
  viewer_role: string
  solution_id?: string
}

const sessionState = vi.hoisted(() => ({
  activeSessionId: "session-1" as string | null,
  sessions: [{ id: "session-1", viewer_role: "owner" }] as Array<{
    id: string
    viewer_role: string
    solution_id?: string
    }>,
}))

const chatViewProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

vi.mock("wouter", () => ({ useLocation: () => ["/", () => {}] }))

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

vi.mock("../src/components/layout/SessionTaskCreateHost", () => ({
  SessionTaskCreateHost: () => null,
}))

const { CenterPanel } = await import("../src/components/layout/CenterPanel")

describe("CenterPanel 的历史回溯入口", () => {
  beforeEach(() => {
    chatViewProps.current = null
    sessionState.activeSessionId = "session-1"
    sessionState.sessions = [{ id: "session-1", viewer_role: "owner" }]
  })

  it("普通会话拿得到回溯入口", () => {
    renderToStaticMarkup(<CenterPanel />)
    expect(typeof chatViewProps.current?.onDoubleEscape).toBe("function")
  })

  it("只读会话不给回溯入口", () => {
    sessionState.sessions = [{ id: "session-1", viewer_role: "viewer" }]
    renderToStaticMarkup(<CenterPanel />)
    expect(chatViewProps.current?.onDoubleEscape).toBeUndefined()
  })

  it("调用方自己接管手势时不覆盖它", () => {
    const own = vi.fn()
    renderToStaticMarkup(<CenterPanel onDoubleEscape={own} />)
    expect(chatViewProps.current?.onDoubleEscape).toBe(own)
  })

  it.each<[string, TestSession]>([
    ["solution_id", { id: "session-1", viewer_role: "owner", solution_id: "skill_editor" }],
  ])("技能编辑器会话（按 %s 认）不装通用回溯", (_label, session) => {
    sessionState.sessions = [session]
    renderToStaticMarkup(<CenterPanel />)
    expect(chatViewProps.current?.onDoubleEscape).toBeUndefined()
  })
})
