import { readdirSync, readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({ currentUserId: "owner-1" as string | null }))

/** 项目列表 fixture。用可变对象而不是写死在 mock 里，用例才能换成"他人邀请"那份。 */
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
    // 项目名仍会出现一次，但来源是悬浮展开层（FactoryWorkspaceSidebar 导出的
    // 包装组件用 collapsed=false 预渲染的完整侧栏，样式隐藏、悬浮才滑出），
    // 不是这个默认关闭的弹层。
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

  /**
   * 统计渲染结果里"整行选中"的次数——底色只应出现在一行上。
   *
   * 只数行级的样式组合（项目行/会话行/草稿行都带 `[--hover-row-surface:...]`），
   * 不数 `hover:bg-sidebar-item-active` 这类悬停态、骨架屏占位块，以及
   * SidebarAction 那个当前页签自身的底色——它们跟"选中了哪一行"无关。
   */
  const countHighlightedRows = (html: string) =>
    (html.match(/bg-sidebar-item-active \[--hover-row-surface:/g) ?? []).length

  /**
   * 取出被高亮那一行里的可读文字（项目名或会话名）。
   *
   * 以行级的样式组合（`hover-row` + 行选中底色）当锚点，把 HTML 切成若干段，
   * 只从"带这个底色的那一段"里剥出文字。断言的是"高亮的到底是哪一行"，而不
   * 只是"高亮了几个"——只数个数的话，高亮跑到错误的行上仍然会通过。
   */
  const highlightedRowTexts = (html: string) =>
    html
      .split(/(?=<div[^>]*hover-row)/)
      .filter((segment) => segment.includes("bg-sidebar-item-active [--hover-row-surface:"))
      .map((segment) => segment.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())

  it("选中会话时项目行不再跟着高亮，同一时刻只有一行亮着", () => {
    // 回归：项目行的底色曾经绑在"展开"上，而当前项目默认展开，于是停在
    // /p/:id/chat/:sid 时项目和会话两行一起亮，看不出选中了谁。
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
    // activeSessionId 为 null 表示停在项目页，此时高亮归项目行。
    const html = renderSidebar(null)

    expect(countHighlightedRows(html)).toBe(1)
    expect(highlightedRowTexts(html)).toEqual(["图书管理系统"])
    // 展开态不再靠底色表达，靠箭头旋转 + 打开的文件夹图标。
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
    // 列表接口只返回我有成员身份的项目，所以"创建者不是我"即被邀请。
    // 标签上写的是**创建者**（接口只下发 owner，"是谁加我进来的"拿不到），
    // 所以 fixture 要带上创建者的展示名。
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
    // 不能写"某某邀请"：同一个项目里任何成员都能加人，Bob 把 Charlie 加进
    // Alice 的项目时，Charlie 看到的是"Alice邀请"，而邀请他的是 Bob。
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
    // 两条判据都只比 user_id。分开写会出现"标着被邀请、却又能删"这种
    // 自相矛盾的界面。
    authState.currentUserId = "member-1"
    const html = renderProjects()
    expect(html).toContain("刘扬的项目")
    expect(html).not.toContain("项目操作")
  })
})

describe("协作项目的标识标签", () => {
  it("三个入口共用同一份判据与样式", () => {
    // 侧栏能列到项目的地方有三处：主列表、收起态的「历史项目」悬浮层、搜索结果。
    // 标签只写在主列表时，同一个项目在主列表说"别人邀请"、在搜索里却跟自己的
    // 项目长得一样。判据和样式收在 InvitedProjectBadge 里，三个入口都渲染它。
    // 侧栏实现拆在 agent-board/sidebar/ 下，按入口文件加上这个目录的全部源码合计计数。
    const sidebarDir = new URL("../src/components/agent-board/sidebar/", import.meta.url)
    const source = [
      readFileSync(
        new URL("../src/components/agent-board/FactoryWorkspaceSidebar.tsx", import.meta.url),
        "utf8",
      ),
      ...readdirSync(sidebarDir).map((name) => readFileSync(new URL(name, sidebarDir), "utf8")),
    ].join("\n")
    expect(source.match(/<InvitedProjectBadge/g)?.length).toBe(3)
    // 内联的样式类不该再散落在各入口。
    expect(source.match(/swf-info-soft/g)?.length).toBe(1)
  })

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
