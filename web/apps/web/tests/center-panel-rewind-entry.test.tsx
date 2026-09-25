import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

// 回归防线：历史回溯入口曾经只挂在左侧面板上，布局改版后左侧面板从对话页和软件
// 工厂都消失了，入口跟着一起没了却不报错。两处的聊天区都是 CenterPanel，所以这里
// 直接盯住 CenterPanel 有没有把回溯手势交给 ChatView。

type TestSession = {
  id: string
  viewer_role: string
  solution_id?: string
  template_id?: string
}

const sessionState = vi.hoisted(() => ({
  activeSessionId: "session-1" as string | null,
  sessions: [{ id: "session-1", viewer_role: "owner" }] as Array<{
    id: string
    viewer_role: string
    solution_id?: string
    template_id?: string
  }>,
}))

const chatViewProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

// CenterPanel 用 wouter 做「已安装技能 → /skills」的导航；这两个用例是 SSR 渲染，
// 没有真实路由环境，只给一个不跳转的桩。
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

vi.mock("../src/components/session/useResyncSessionSkills", () => ({
  useResyncSessionSkills: () => ({ isResyncing: false, resync: vi.fn() }),
}))

// 建后台任务的弹层宿主跟着 CenterPanel 走（要 react-query 的 provider），
// 这个用例只关心回溯入口，直接替掉。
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

  // 技能编辑器的 embed 布局不传 onDoubleEscape，但它的会话有自己的回溯语义
  // （连技能文件一起恢复、时间线不分叉），不能被通用回溯顶掉。
  it.each<[string, TestSession]>([
    ["solution_id", { id: "session-1", viewer_role: "owner", solution_id: "skill_editor" }],
    ["template_id", { id: "session-1", viewer_role: "owner", template_id: "skill_editor" }],
  ])("技能编辑器会话（按 %s 认）不装通用回溯", (_label, session) => {
    sessionState.sessions = [session]
    renderToStaticMarkup(<CenterPanel />)
    expect(chatViewProps.current?.onDoubleEscape).toBeUndefined()
  })
})
