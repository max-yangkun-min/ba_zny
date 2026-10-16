import { HoverRowActions } from "@/components/common/HoverRowActions"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { cn } from "@/lib/utils"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import {
  ChevronRight,
  Folder,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Trash2,
} from "lucide-react"
import { useLocation } from "wouter"
import { InvitedProjectBadge } from "./InvitedProjectBadge"
import { FactorySidebarProjectsLoading, FactorySidebarSessionsLoading } from "./sidebar-loading"
import { type SessionRowContext, SidebarSessionRow } from "./SidebarSessionRow"
import {
  canDeleteFactoryProject,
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
  onDeleteProject: () => void
}

export function SidebarProjectList({
  projectsPending,
  projectsError,
  visibleProjects,
  isExpanded,
  sessionsByProjectId,
  isSessionsLoading,
  showAllSessionProjectIds,
  ...itemProps
}: {
  projectsPending: boolean
  projectsError: boolean
  visibleProjects: SidebarProject[]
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
  onDeleteProject: (project: SidebarProject) => void
}) {
  return (
    <section
      aria-labelledby="factory-sidebar-projects-heading"
      className="flex flex-col gap-px"
    >
      {projectsPending && visibleProjects.length === 0 ? (
        <FactorySidebarProjectsLoading />
      ) : projectsError && visibleProjects.length === 0 ? (
        <p className="px-2 py-3 text-[13px] text-muted-foreground">
          项目列表暂时无法读取
        </p>
      ) : visibleProjects.map((project) => (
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
          onDeleteProject={() => itemProps.onDeleteProject(project)}
        />
      ))}
    </section>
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
  onDeleteProject,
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
          {canDeleteFactoryProject(project.user_id, currentUserId) ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="grid h-7 w-7 place-items-center rounded-[8px] text-muted-foreground hover:bg-sidebar-item-active hover:text-foreground"
                  title="项目操作"
                  aria-label={`${project.name} 项目操作`}
                >
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-32">
                <DropdownMenuItem variant="destructive" onSelect={onDeleteProject}>
                  <Trash2 size={14} />
                  删除项目
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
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
