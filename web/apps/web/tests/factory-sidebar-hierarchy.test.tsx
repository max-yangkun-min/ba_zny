import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({ currentUserId: "owner-1" as string | null }))

const projectsFixture = vi.hoisted(() => ({
  value: [
    {
      id: 7,
      user_id: "owner-1",
      name: "图书管理系统",
      description: "",
      workspace_path: "/root/library",
      created_at: "2026-07-29T00:00:00Z",
      updated_at: "2026-07-29T00:00:00Z",
    },
  ] as Array<Record<string, unknown>>,
}))

vi.mock("@/agent", () => ({
  apiFetchResponse: vi.fn(),
  appDevTemplatesApi: { list: vi.fn() },
  deleteSessionEverywhere: vi.fn(),
  findCachedSession: () => undefined,
  getSocket: () => ({ onSessionUpdated: () => () => undefined }),
  invalidateSessionLists: vi.fn(),
  useAuthStore: (selector: (state: { user: { id: string } | null }) => unknown) =>
    selector({ user: authState.currentUserId ? { id: authState.currentUserId } : null }),
  useSessionStore: (selector: (state: { clearActiveSession: () => void }) => unknown) =>
    selector({ clearActiveSession: () => undefined }),
}))

vi.mock("@/components/layout/SidebarUserFooter", () => ({
  SidebarUserFooter: () => <footer />,
}))

vi.mock("@/agent/api/public-config", () => ({
  useAgentAppearance: () => ({
    softwareFactoryTitle: "软件工厂",
    softwareFactoryLogoUrl: "/images/scenes/software-factory.png",
  }),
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
      return { data: projectsFixture.value }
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
  InvitedProjectBadge,
  isInvitedFactoryProject,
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
    projectsFixture.value = [
      {
        id: 7,
        user_id: "owner-1",
        name: "图书管理系统",
        description: "",
        workspace_path: "/root/library",
        created_at: "2026-07-29T00:00:00Z",
        updated_at: "2026-07-29T00:00:00Z",
      },
    ]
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
    expect(html).toContain("图书管理系统")
  })
})

describe("软件工厂侧栏选中高亮", () => {
  const project = {
    id: 7,
    name: "图书管理系统",
    description: "",
    user_id: "owner-1",
    created_at: "2026-07-29T00:00:00Z",
    updated_at: "2026-07-29T00:00:00Z",
  }

  const renderSidebar = (activeSessionId: string | null) =>
    renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={project}
        currentSessions={[
          { ...session("chat-1"), label: "梳理借阅流程" },
          { ...session("chat-2"), label: "整理归还流程" },
        ]}
        activeSessionId={activeSessionId}
        collapsed={false}
        creatingConversation={false}
        onToggle={() => undefined}
        onCreateConversation={() => undefined}
        onSelectSession={() => undefined}
        onRenameSession={async () => undefined}
        onRemoveSession={() => undefined}
      />,
    )

  const countHighlightedRows = (html: string) =>
    (html.match(/bg-sidebar-item-active \[--hover-row-surface:/g) ?? []).length

  const highlightedRowTexts = (html: string) =>
    html
      .split(/(?=<div[^>]*hover-row)/)
      .filter((segment) => segment.includes("bg-sidebar-item-active [--hover-row-surface:"))
      .map((segment) => segment.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())

  it("选中会话时项目行不再跟着高亮，同一时刻只有一行亮着", () => {
    const html = renderSidebar("chat-1")
    expect(countHighlightedRows(html)).toBe(1)
    expect(highlightedRowTexts(html)).toEqual(["梳理借阅流程"])
  })

  it("切到另一条会话时高亮跟着走，仍只有一行", () => {
    const html = renderSidebar("chat-2")
    expect(countHighlightedRows(html)).toBe(1)
    expect(highlightedRowTexts(html)).toEqual(["整理归还流程"])
  })

  it("没有选中会话时项目行高亮，展开仍由图标表达", () => {
    const html = renderSidebar(null)

    expect(countHighlightedRows(html)).toBe(1)
    expect(highlightedRowTexts(html)).toEqual(["图书管理系统"])
    expect(html).toContain("rotate-90")
  })
})

describe("软件工厂项目协作身份标签", () => {
  const renderProjects = () =>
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

  beforeEach(() => {
    projectsFixture.value = [
      {
        id: 7,
        user_id: "someone-else",
        name: "底牌军师-德州扑克",
        description: "",
        owner_display_name: "刘扬",
        owner_username: "liuyang",
        workspace_path: "/root/poker",
        created_at: "2026-07-29T00:00:00Z",
        updated_at: "2026-07-29T00:00:00Z",
      },
    ]
  })

  it("别人创建的项目标出「<创建者>的项目」", () => {
    authState.currentUserId = "member-1"
    expect(renderProjects()).toContain("刘扬的项目")
  })

  it("没有展示名时退回登录名", () => {
    ;(projectsFixture.value[0] as Record<string, unknown>).owner_display_name = null
    authState.currentUserId = "member-1"
    expect(renderProjects()).toContain("liuyang的项目")
  })

  it("展示名与登录名都取不到时退回「他人的项目」，不空成「的项目」", () => {
    const project = projectsFixture.value[0] as Record<string, unknown>
    project.owner_display_name = null
    project.owner_username = null
    authState.currentUserId = "member-1"
    const html = renderProjects()
    expect(html).toContain("他人的项目")
    expect(html).not.toContain(">的项目<")
  })

  it("自己创建的项目不标", () => {
    authState.currentUserId = "someone-else"
    expect(renderProjects()).not.toContain("的项目")
  })

  it("取不到当前用户身份时不标：比不出归属就先别下结论", () => {
    authState.currentUserId = null
    expect(renderProjects()).not.toContain("邀请")
  })

  it("标签与删除入口同源：受邀项目不显示项目操作", () => {
    authState.currentUserId = "member-1"
    const html = renderProjects()
    expect(html).toContain("刘扬的项目")
    expect(html).not.toContain("项目操作")
  })
})

describe("协作项目的标识标签", () => {

  it("他人邀请的项目显示创建者，自己的项目不显示", () => {
    const invited = { user_id: "owner-1", owner_display_name: "张三", owner_username: "zhangsan" }
    expect(isInvitedFactoryProject(invited.user_id, "me-1")).toBe(true)
    const html = renderToStaticMarkup(
      <InvitedProjectBadge project={invited} currentUserId="me-1" />,
    )
    expect(html).toContain("张三的项目")

    expect(isInvitedFactoryProject("me-1", "me-1")).toBe(false)
    expect(
      renderToStaticMarkup(<InvitedProjectBadge project={{ user_id: "me-1" }} currentUserId="me-1" />),
    ).toBe("")
  })

  it("拿不到用户资料时退回「他人」而不是空成「邀请」", () => {
    const html = renderToStaticMarkup(
      <InvitedProjectBadge project={{ user_id: "owner-1" }} currentUserId="me-1" />,
    )
    expect(html).toContain("他人的项目")
  })
})

describe("工厂分支入口归属", () => {
  it.each([undefined, "owner-1", "other-user"])("复用会话归属规则：%s", (owner) => {
    authState.currentUserId = "owner-1"
    const html = renderToStaticMarkup(
      <FactoryWorkspaceSidebar
        currentProject={{
          id: 7,
          name: "项目",
          description: "",
          user_id: "owner-1",
          created_at: "2026-09-18",
          updated_at: "2026-09-18",
        }}
        currentSessions={[{ ...session("branch-session"), owner_user_id: owner }]}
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
    expect(html.includes('aria-label="对话分支"')).toBe(owner !== "other-user")
  })
})
