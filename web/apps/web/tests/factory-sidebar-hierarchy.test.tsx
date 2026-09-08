import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({ currentUserId: "owner-1" as string | null }))

vi.mock("@/agent", () => ({
  apiFetchResponse: vi.fn(),
  appDevTemplatesApi: { list: vi.fn() },
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) =>
    selector({ user: authState.currentUserId ? { id: authState.currentUserId } : null }),
  useSessionStore: (
    selector: (state: {
      sessions: Array<{ id: string; intent?: string }>
      fetchAllSessions: () => Promise<void>
      clearActiveSession: () => void
    }) => unknown,
  ) =>
    selector({
      sessions: [],
      fetchAllSessions: async () => undefined,
      clearActiveSession: () => undefined,
    }),
}))

vi.mock("@/components/layout/SidebarUserFooter", () => ({
  SidebarUserFooter: () => <footer />,
}))

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQueries: () => [],
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
    removeQueries: vi.fn(),
    setQueryData: vi.fn(),
  }),
  useQuery: ({ queryKey }: { queryKey: string[] }) => {
    if (queryKey[1] === "projects") {
      return {
        data: [
          {
            id: 7,
            user_id: "owner-1",
            name: "图书管理系统",
            description: "",
            workspace_path: "/root/library",
            created_at: "2026-07-29T00:00:00Z",
            updated_at: "2026-07-29T00:00:00Z",
          },
        ],
      }
    }
    if (queryKey[1] === "templates") return { data: { items: [] } }
    return { data: [] }
  },
}))

vi.mock("wouter", () => ({
  useLocation: () => ["/projects", vi.fn()],
}))

import {
  type SidebarSession,
  buildFactorySessionTree,
  FactoryWorkspaceSidebar,
} from "../src/components/agent-board/FactoryWorkspaceSidebar"

function session(
  sessionId: string,
  boardTaskOriginSessionId: string | null = null,
): SidebarSession {
  return {
    session_id: sessionId,
    session_type: boardTaskOriginSessionId ? "agent_board_task" : "coding",
    label: sessionId,
    biz_role_id: "default",
    created_at: "2026-07-29T00:00:00Z",
    board_task_origin_session_id: boardTaskOriginSessionId,
  }
}

function designSession(
  sessionId: string,
  originSessionId: string,
  extra: Partial<SidebarSession> = {},
): SidebarSession {
  return {
    ...session(sessionId, originSessionId),
    solution_id: "elite-design",
    biz_role_id: "elite-design-designer",
    // 服务端以前台身份建专业设计任务的会话，用户要点进去干活。
    is_headless: false,
    ...extra,
  }
}

describe("软件工厂侧栏会话树", () => {
  it("把看板对话挂到发起它的对话下面", () => {
    const tree = buildFactorySessionTree([
      session("chat-1"),
      session("board-1", "chat-1"),
      session("board-2", "chat-1"),
      session("chat-2"),
    ])

    expect(tree.roots.map((item) => item.session_id)).toEqual(["chat-1", "chat-2"])
    expect(tree.childrenByParent.get("chat-1")?.map((item) => item.session_id)).toEqual([
      "board-1",
      "board-2",
    ])
  })

  it("专业设计任务不挂到发起对话下面，直接当根节点", () => {
    const tree = buildFactorySessionTree([
      session("chat-1"),
      session("board-1", "chat-1"),
      designSession("design-1", "chat-1"),
    ])

    expect(tree.roots.map((item) => item.session_id)).toEqual(["chat-1", "design-1"])
    expect(tree.childrenByParent.get("chat-1")?.map((item) => item.session_id)).toEqual([
      "board-1",
    ])
  })

  it("一张设计卡片只留最新那条会话，返工换掉的旧会话不再显示", () => {
    // 返工会为同一张卡片建新会话，旧的会话链接行仍然留着。不收敛的话每返工一次
    // 就多一行，用户点进旧的还能继续聊，而 status/export 顺着卡片解析到新的。
    const tree = buildFactorySessionTree([
      session("chat-1"),
      designSession("design-old", "chat-1", {
        board_task_id: 9,
        created_at: "2026-09-01T00:00:00Z",
      }),
      designSession("design-new", "chat-1", {
        board_task_id: 9,
        created_at: "2026-09-03T00:00:00Z",
      }),
      // 另一张卡片不受影响。
      designSession("design-other", "chat-1", {
        board_task_id: 10,
        created_at: "2026-09-02T00:00:00Z",
      }),
    ])

    expect(tree.roots.map((item) => item.session_id)).toEqual([
      "chat-1",
      "design-new",
      "design-other",
    ])
  })

  it("发起对话不在列表里的看板对话仍然当根节点显示", () => {
    const tree = buildFactorySessionTree([
      session("board-1", "chat-removed"),
      session("board-2", null),
    ])

    expect(tree.roots.map((item) => item.session_id)).toEqual(["board-1", "board-2"])
  })

  it("父链成环时不吞掉任何会话", () => {
    const tree = buildFactorySessionTree([
      session("a", "b"),
      session("b", "a"),
      session("c", "b"),
    ])

    const rendered = new Set([
      ...tree.roots.map((item) => item.session_id),
      ...[...tree.childrenByParent.values()].flatMap((items) =>
        items.map((item) => item.session_id),
      ),
    ])
    expect(rendered).toEqual(new Set(["a", "b", "c"]))
  })
})

describe("软件工厂侧栏层级", () => {
  beforeEach(() => {
    authState.currentUserId = "owner-1"
  })

  it("将项目和草稿呈现为互不嵌套的同级分组", () => {
    const html = renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={null}
        currentSessions={[]}
        drafts={[
          {
            session_id: "draft-1",
            session_type: "draft",
            label: "我要做一个图书管理系统",
            biz_role_id: "default",
            created_at: "2026-07-29T00:00:00Z",
          },
        ]}
        activeSessionId={null}
        collapsed={false}
        creatingConversation={false}
        onToggle={() => undefined}
        onCreateConversation={() => undefined}
        onSelectDraft={() => undefined}
        onSelectSession={() => undefined}
        onRenameSession={async () => undefined}
        onRemoveSession={() => undefined}
      />,
    )

    const projectsStart = html.indexOf('aria-labelledby="factory-sidebar-projects-heading"')
    const draftsStart = html.indexOf('aria-labelledby="factory-sidebar-drafts-heading"')

    expect(projectsStart).toBeGreaterThan(-1)
    expect(draftsStart).toBeGreaterThan(projectsStart)
    expect(html.slice(projectsStart, draftsStart)).toContain("图书管理系统")
    expect(html.slice(projectsStart, draftsStart)).not.toContain("草稿")
    expect(html.slice(draftsStart)).toContain("我要做一个图书管理系统")
  })

  it("默认收起看板对话，只留展开入口", () => {
    const html = renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={{
          id: 7,
          name: "图书管理系统",
          description: "",
          user_id: "owner-1",
          created_at: "2026-07-29T00:00:00Z",
          updated_at: "2026-07-29T00:00:00Z",
        }}
        currentSessions={[
          { ...session("chat-1"), label: "梳理借阅流程" },
          { ...session("board-1", "chat-1"), label: "看板任务 - 建借阅表" },
        ]}
        activeSessionId={null}
        collapsed={false}
        creatingConversation={false}
        onToggle={() => undefined}
        onCreateConversation={() => undefined}
        onSelectSession={() => undefined}
        onRenameSession={async () => undefined}
        onRemoveSession={() => undefined}
      />,
    )

    expect(html).toContain("梳理借阅流程")
    expect(html).not.toContain("看板任务 - 建借阅表")
    expect(html).toContain('aria-label="展开看板对话（1）"')
  })

  it("专业设计任务直接显示在对话列表里，不藏在展开入口后面", () => {
    const html = renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={{
          id: 7,
          name: "图书管理系统",
          description: "",
          user_id: "owner-1",
          created_at: "2026-07-29T00:00:00Z",
          updated_at: "2026-07-29T00:00:00Z",
        }}
        currentSessions={[
          { ...session("chat-1"), label: "梳理借阅流程" },
          { ...designSession("design-1", "chat-1"), label: "借阅体验原型" },
        ]}
        activeSessionId={null}
        collapsed={false}
        creatingConversation={false}
        onToggle={() => undefined}
        onCreateConversation={() => undefined}
        onSelectSession={() => undefined}
        onRenameSession={async () => undefined}
        onRemoveSession={() => undefined}
      />,
    )

    expect(html).toContain("借阅体验原型")
    expect(html).not.toContain("展开看板对话")
  })

  it("只向项目创建者显示项目操作入口", () => {
    const renderSidebar = () =>
      renderToStaticMarkup(
        <FactoryWorkspaceSidebar
          currentProject={null}
          currentSessions={[]}
          activeSessionId={null}
          collapsed={false}
          creatingConversation={false}
          onToggle={() => undefined}
          onCreateConversation={() => undefined}
          onSelectSession={() => undefined}
          onRenameSession={async () => undefined}
          onRemoveSession={() => undefined}
        />,
      )

    expect(renderSidebar()).toContain('aria-label="图书管理系统 项目操作"')

    authState.currentUserId = "member-1"
    expect(renderSidebar()).not.toContain('aria-label="图书管理系统 项目操作"')
  })

  it("折叠后只保留一个历史项目入口（点击开合，不挂 hover，避免跟悬浮展开层冲突）", () => {
    const html = renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={null}
        currentSessions={[]}
        activeSessionId={null}
        collapsed
        creatingConversation={false}
        onToggle={() => undefined}
        onCreateConversation={() => undefined}
        onSelectSession={() => undefined}
        onRenameSession={async () => undefined}
        onRemoveSession={() => undefined}
      />,
    )

    // 收窄的 rail 本身只有这一个历史项目入口（点击开合，不再挂 onMouseEnter——
    // 那会跟收起态悬浮展开整个侧栏同时触发，两层悬浮内容叠在一起）。弹层默认
    // 关闭，不会把内容渲染进服务端 HTML。
    expect(html.match(/aria-label="历史项目"/g)).toHaveLength(1)
    // 项目名仍会出现一次，但来源是悬浮展开层（FactoryWorkspaceSidebar 导出的
    // 包装组件用 collapsed=false 预渲染的完整侧栏，样式隐藏、悬浮才滑出），
    // 不是这个默认关闭的弹层。
    expect(html).toContain("图书管理系统")
  })
})
