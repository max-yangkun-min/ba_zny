import { HoverRowActions } from "@/components/common/HoverRowActions"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { cn } from "@/lib/utils"
import { type ProjectAction, ProjectActionsMenu } from "@/components/studio/app-dev/ProjectActionsMenu"
import {
  ChevronRight,
  Folder,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  Plus,
} from "lucide-react"
import { useLocation } from "wouter"
import { SidebarSectionHeader } from "./SidebarSectionHeader"
import { InvitedProjectBadge } from "./InvitedProjectBadge"
import { FactorySidebarProjectsLoading, FactorySidebarSessionsLoading } from "./sidebar-loading"
import { type SessionRowContext, SidebarSessionRow } from "./SidebarSessionRow"
import {
  factorySessionAncestors,
  type SidebarProject,
  type SidebarSession,
} from "./session-tree"

interface ProjectItemProps {
  project: SidebarProject
  expanded: boolean
  sessions: SidebarSession[]
  sessionsLoading: boolean
  showAllSessions: boolean
  creatingProjectId: number | null
  creatingConversation: boolean
  rowCtx: SessionRowContext
  onToggleExpanded: () => void
  onToggleShowAllSessions: () => void
  onCreateConversation: () => void
  onAction: (action: ProjectAction) => void
}

export function SidebarProjectList({
  projectsPending,
  projectsError,
  visibleProjects,
  pinnedExpanded,
  projectsExpanded,
  onTogglePinned,
  onToggleProjects,
  onCreateProject,
  isExpanded,
  sessionsByProjectId,
  isSessionsLoading,
  showAllSessionProjectIds,
  ...itemProps
}: {
  projectsPending: boolean
  projectsError: boolean
  visibleProjects: SidebarProject[]
  pinnedExpanded: boolean
  projectsExpanded: boolean
  onTogglePinned: () => void
  onToggleProjects: () => void
  onCreateProject: () => void
  isExpanded: (projectId: number) => boolean
  sessionsByProjectId: Map<number, SidebarSession[]>
  isSessionsLoading: (projectId: number) => boolean
  showAllSessionProjectIds: Set<number>
  creatingProjectId: number | null
  creatingConversation: boolean
  rowCtx: SessionRowContext
  onToggleExpanded: (projectId: number) => void
  onToggleShowAllSessions: (projectId: number) => void
  onCreateConversation: (projectId: number) => void
  onProjectAction: (action: ProjectAction, project: SidebarProject) => void
}) {
  const pinned = visibleProjects.filter((project) => project.is_favorite)
  const ordinary = visibleProjects.filter((project) => !project.is_favorite)
  const renderProject = (project: SidebarProject) => (
    <SidebarProjectItem
      key={project.id}
      project={project}
      expanded={isExpanded(project.id)}
      sessions={sessionsByProjectId.get(project.id) ?? []}
      sessionsLoading={isSessionsLoading(project.id)}
      showAllSessions={showAllSessionProjectIds.has(project.id)}
      creatingProjectId={itemProps.creatingProjectId}
      creatingConversation={itemProps.creatingConversation}
      rowCtx={itemProps.rowCtx}
      onToggleExpanded={() => itemProps.onToggleExpanded(project.id)}
      onToggleShowAllSessions={() => itemProps.onToggleShowAllSessions(project.id)}
      onCreateConversation={() => itemProps.onCreateConversation(project.id)}
      onAction={(action) => itemProps.onProjectAction(action, project)}
    />
  )

  return (
    <>
      {pinned.length > 0 && (
        <section aria-label="置顶项目" className="group/section flex flex-col gap-px">
          <SidebarSectionHeader label="置顶" expanded={pinnedExpanded} onToggle={onTogglePinned} />
          {pinnedExpanded && pinned.map(renderProject)}
        </section>
      )}
      <section aria-label="普通项目" className="group/section flex flex-col gap-px">
        <SidebarSectionHeader
          label="项目"
          expanded={projectsExpanded}
          onToggle={onToggleProjects}
          trailing={
            <button
              type="button"
              onClick={onCreateProject}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-[8px] hover:bg-sidebar-item-hover hover:text-foreground"
              title="新建项目"
              aria-label="新建项目"
            >
              <Plus size={14} />
            </button>
          }
        />
        {projectsExpanded && (
          projectsPending && ordinary.length === 0 ? (
            <FactorySidebarProjectsLoading />
          ) : projectsError && ordinary.length === 0 ? (
            <p className="px-2 py-3 text-[13px] text-muted-foreground">项目列表暂时无法读取</p>
          ) : ordinary.map(renderProject)
        )}
      </section>
    </>
  )
}

function SidebarProjectItem({
  project,
  expanded,
  sessions,
  sessionsLoading,
  showAllSessions,
  creatingProjectId,
  creatingConversation,
  rowCtx,
  onToggleExpanded,
  onToggleShowAllSessions,
  onCreateConversation,
  onAction,
}: ProjectItemProps) {
  const [, navigate] = useLocation()
  const { activeSessionId, currentUserId } = rowCtx
  const tree = rowCtx.sessionTreeByProjectId.get(project.id)
  const rootSessions = tree?.roots ?? sessions
  const isOwnSession = (session: SidebarSession) =>
    !session.owner_user_id || session.owner_user_id === currentUserId
  const isOwnSubtree = (item: SidebarSession): boolean =>
    isOwnSession(item) ||
    (tree?.childrenByParent.get(item.session_id) ?? []).some(isOwnSubtree)
  const ownSessions = rootSessions.filter(isOwnSubtree)
  const otherSessions = rootSessions.filter((item) => !isOwnSubtree(item))
  const activeAncestors = new Set(
    tree && activeSessionId ? factorySessionAncestors(tree, activeSessionId) : [],
  )
  const shownOtherSessions = showAllSessions
    ? otherSessions
    : otherSessions.filter(
        (item) =>
          item.session_id === activeSessionId || activeAncestors.has(item.session_id),
      )
  const projectSelected = project.id === rowCtx.currentProjectId && !activeSessionId
  return (
    <div>
      <div
        className={cn(
          "hover-row group/project flex items-center rounded-[8px] hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]",
          projectSelected &&
            "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]",
        )}
      >
        <button
          type="button"
          onClick={onToggleExpanded}
          className="grid h-9 w-6 shrink-0 place-items-center text-muted-foreground"
          title={expanded ? "收起对话" : "展开对话"}
        >
          <ChevronRight
            size={14}
            className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
          />
        </button>
        <button
          type="button"
          onClick={() => navigate(factoryProjectPath(project.id))}
          className="flex h-9 min-w-0 flex-1 items-center gap-3 pr-2 text-left"
          title={project.name}
        >
          <span className="grid h-[18px] w-[18px] shrink-0 place-items-center text-muted-foreground">
            {expanded ? <FolderOpen size={18} /> : <Folder size={18} />}
          </span>
          <span className="min-w-0 flex-1 truncate text-xs">{project.name}</span>
          <InvitedProjectBadge project={project} currentUserId={currentUserId} />
        </button>
        <HoverRowActions className="pr-1" visible={creatingProjectId === project.id}>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              onCreateConversation()
            }}
            disabled={creatingConversation || creatingProjectId !== null}
            className="grid h-7 w-7 place-items-center rounded-[8px] text-muted-foreground hover:bg-sidebar-item-active hover:text-foreground disabled:pointer-events-none"
            title="新建对话"
            aria-label="新建对话"
          >
            {creatingProjectId === project.id ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <MessageSquarePlus size={14} />
            )}
          </button>
          <ProjectActionsMenu
            project={project}
            currentUserId={currentUserId}
            onAction={onAction}
            className="grid h-7 w-7 place-items-center rounded-[8px] text-muted-foreground hover:bg-sidebar-item-active hover:text-foreground"
          />
        </HoverRowActions>
      </div>

      {expanded ? (
        <div className="flex flex-col gap-px">
          {ownSessions.map((session) => (
            <SidebarSessionRow key={session.session_id} project={project} session={session} ctx={rowCtx} />
          ))}
          {otherSessions.length > 0 ? (
            <button
              type="button"
              onClick={onToggleShowAllSessions}
              className="flex h-9 w-full items-center gap-2 rounded-[10px] pl-6 pr-2 text-[13px] text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
            >
              <ChevronRight
                size={12}
                style={{
                  transitionDuration: "var(--motion-duration-fast)",
                  transitionTimingFunction: "var(--motion-ease-enter)",
                }}
                className={cn("shrink-0 transition-transform", showAllSessions && "rotate-90")}
              />
              <span className="truncate">
                {showAllSessions
                  ? "折叠其他人会话"
                  : `展开其他人会话（${otherSessions.length}）`}
              </span>
            </button>
          ) : null}
          {shownOtherSessions.map((session) => (
            <SidebarSessionRow key={session.session_id} project={project} session={session} ctx={rowCtx} />
          ))}
          {sessions.length === 0 && sessionsLoading ? (
            <FactorySidebarSessionsLoading />
          ) : null}
          {sessions.length === 0 && !sessionsLoading ? (
            <p className="py-2 pl-6 pr-2 text-[13px] text-muted-foreground">暂无对话</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
