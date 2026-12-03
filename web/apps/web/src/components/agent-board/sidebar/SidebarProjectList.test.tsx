import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { Router } from "wouter"
import { SidebarProjectList } from "./SidebarProjectList"

vi.mock("./SidebarSessionRow", () => ({ SidebarSessionRow: () => null }))

const noop = () => {}
const ordinary = { id: 1, name: "普通示例", description: "", created_at: "", updated_at: "" }
const pinned = { ...ordinary, id: 2, name: "置顶示例", is_favorite: true }

function renderList({
  projects = [ordinary, pinned],
  projectsExpanded = true,
  pinnedExpanded = true,
} = {}) {
  return renderToStaticMarkup(
    <Router ssrPath="/projects">
      <SidebarProjectList
        projectsPending={false}
        projectsError={false}
        visibleProjects={projects}
        pinnedExpanded={pinnedExpanded}
        projectsExpanded={projectsExpanded}
        onTogglePinned={noop}
        onToggleProjects={noop}
        onCreateProject={noop}
        isExpanded={() => false}
        sessionsByProjectId={new Map()}
        isSessionsLoading={() => false}
        showAllSessionProjectIds={new Set()}
        creatingProjectId={null}
        creatingConversation={false}
        rowCtx={{
          currentProjectId: undefined,
          activeSessionId: null,
          sessionTreeByProjectId: new Map(),
          expandedSessionIds: new Set(),
          toggleSessionExpanded: noop,
          editingSessionId: null,
          sessionTitleDraft: "",
          sessionTitleSaving: false,
          setSessionTitleDraft: noop,
          cancelRename: noop,
          saveSessionTitle: async () => {},
          beginRenameSession: noop,
          openSessionRow: noop,
          onRemoveSession: noop,
          getSessionTitle: (session) => session.label,
        }}
        onToggleExpanded={noop}
        onToggleShowAllSessions={noop}
        onCreateConversation={noop}
        onProjectAction={noop}
      />
    </Router>,
  )
}

describe("软件工厂侧栏项目分区", () => {
  it("置顶在上，每个项目只属于一个分区", () => {
    const html = renderList()
    const ordinarySection = html.indexOf('aria-label="普通项目"')
    expect(ordinarySection).toBeGreaterThan(0)
    expect(html.slice(0, ordinarySection)).toContain('title="置顶示例"')
    expect(html).not.toContain('aria-label="已置顶"')
    expect(html.slice(ordinarySection)).not.toContain('title="置顶示例"')
    expect(html.slice(0, ordinarySection)).not.toContain('title="普通示例"')
    expect(html.slice(ordinarySection)).toContain('title="普通示例"')
  })

  it("两个分区独立折叠，置顶为空时隐藏分区", () => {
    expect(renderList({ pinnedExpanded: false })).not.toContain('title="置顶示例"')
    expect(renderList({ pinnedExpanded: false })).toContain('title="普通示例"')
    expect(renderList({ projectsExpanded: false })).toContain('title="置顶示例"')
    expect(renderList({ projectsExpanded: false })).not.toContain('title="普通示例"')
    expect(renderList({ projects: [ordinary] })).not.toContain('aria-label="置顶项目"')
  })
})
