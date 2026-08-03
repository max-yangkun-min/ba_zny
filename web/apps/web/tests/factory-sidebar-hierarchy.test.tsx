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

import { FactoryWorkspaceSidebar } from "../src/components/agent-board/FactoryWorkspaceSidebar"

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

  it("折叠后只保留一个历史项目入口", () => {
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

    expect(html.match(/aria-label="历史项目"/g)).toHaveLength(1)
    expect(html).not.toContain("图书管理系统")
  })
})
