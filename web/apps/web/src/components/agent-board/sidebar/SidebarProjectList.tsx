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

/** 展开态侧栏的项目主列表（收起态走「历史项目」弹层）。行之间只留 1px 间距。 */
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
    // 行之间只留 1px：行高已经是 36px，靠留白分隔就够了，再加间距会把
    // 同一组的项拆散成一块块。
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
  // 只铺开根节点：看板对话跟在各自的发起对话下面，由那一行自己控制展开。
  const tree = rowCtx.sessionTreeByProjectId.get(project.id)
  const rootSessions = tree?.roots ?? sessions
  // 本人会话：无拥有者信息（老会话）或拥有者就是当前用户
  const isOwnSession = (session: SidebarSession) =>
    !session.owner_user_id || session.owner_user_id === currentUserId
  // 按整棵子树判「本人」：任务可能是别人的对话发起、指派给我，我认领后
  // 那条看板对话归我。只看根节点的话，我自己的对话会跟着别人的根一起被
  // 折进「其他人会话」，在自己的列表里凭空消失。
  const isOwnSubtree = (item: SidebarSession): boolean =>
    isOwnSession(item) ||
    (tree?.childrenByParent.get(item.session_id) ?? []).some(isOwnSubtree)
  const ownSessions = rootSessions.filter(isOwnSubtree)
  const otherSessions = rootSessions.filter((item) => !isOwnSubtree(item))
  const activeAncestors = new Set(
    tree && activeSessionId ? factorySessionAncestors(tree, activeSessionId) : [],
  )
  // 折叠时仍保留当前选中的他人会话（可能是正在只读查看的会话）；选中的
  // 是它底下的看板对话时也要留着，否则那条链整个看不见。
  const shownOtherSessions = showAllSessions
    ? otherSessions
    : otherSessions.filter(
        (item) =>
          item.session_id === activeSessionId || activeAncestors.has(item.session_id),
      )
  // 项目行的底色只表达「选中」，不表达「展开」。展开由左侧箭头的
  // 旋转表达；两者共用 bg-sidebar-item-active 的话，停在
  // /p/:id/chat/:sessionId 时当前项目默认展开、当前会话又选中，
  // 同一时刻会有两行亮着，看不出到底选中了谁。
  // 项目本身被选中 = 它就是当前项目、且当前没有选中它底下的会话
  // （草稿也走同一个 activeSessionId，一并覆盖）。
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
          {/* 别人创建、邀请我加入的项目标一下来源：列表里"我的"和"别人拉我进来的"
              混在一起，不标的话点进去才发现不是自己的，权限差异要事后才暴露。 */}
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

      {/* 缩进靠子项自己的 pl-6，不画竖线：竖线要占一列宽度，行悬停时
          背景在竖线处断开，而缩进本身已经把层级说清楚了。 */}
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
