import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { isEliteDesignSession } from "@/lib/design-sessions"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { ChevronRight, Folder, FolderOpen, ListTodo, MessageSquare, WandSparkles } from "lucide-react"
import type { Dispatch, SetStateAction } from "react"
import { useLocation } from "wouter"
import { InvitedProjectBadge } from "./InvitedProjectBadge"
import { FactorySidebarProjectsLoading } from "./sidebar-loading"
import type { FactorySessionTree, SidebarProject, SidebarSession } from "./session-tree"

/**
 * 收起态的「历史项目」弹层。只用点击开合（不挂 hover）：跟收窄 rail 悬浮展开整个侧栏是
 * 两套不冲突的交互，之前挂过 onMouseEnter 自动展开会跟悬浮展开同时触发，两层悬浮内容叠在一起。
 */
export function SidebarHistoryPopover({
  open,
  onOpenChange,
  projectsPending,
  projectsError,
  visibleProjects,
  sessionTreeByProjectId,
  sessionsByProjectId,
  isSessionsLoading,
  collapsedProjectIds,
  onCollapsedProjectIdsChange,
  currentUserId,
  getSessionTitle,
  openSessionRow,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectsPending: boolean
  projectsError: boolean
  visibleProjects: SidebarProject[]
  sessionTreeByProjectId: Map<number, FactorySessionTree>
  sessionsByProjectId: Map<number, SidebarSession[]>
  isSessionsLoading: (projectId: number) => boolean
  /** 这个弹层里被折叠的项目（默认全展开），跟主列表的展开状态是两份独立状态 */
  collapsedProjectIds: Set<number>
  onCollapsedProjectIdsChange: Dispatch<SetStateAction<Set<number>>>
  currentUserId?: string
  getSessionTitle: (session: SidebarSession) => string
  openSessionRow: (projectId: number, session: SidebarSession) => void
}) {
  const [, navigate] = useLocation()
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>
        <button
          type="button"
          onClick={() => onOpenChange(!open)}
          className={`grid h-10 w-full place-items-center rounded-[8px] transition-colors hover:bg-sidebar-item-hover ${
            open ? "bg-sidebar-item-active text-foreground" : ""
          }`}
          title="历史项目"
          aria-label="历史项目"
          aria-expanded={open}
        >
          <ListTodo size={18} />
        </button>
      </PopoverAnchor>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={2}
        className="max-h-[min(72vh,640px)] w-[328px] gap-0 overflow-hidden p-0"
      >
        <div className="min-h-0 overflow-y-auto p-2">
          {projectsPending ? (
            <FactorySidebarProjectsLoading count={4} />
          ) : projectsError ? (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              历史项目暂时无法读取
            </p>
          ) : visibleProjects.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">
              还没有历史项目
            </p>
          ) : (
            visibleProjects.map((project) => {
              const expanded = !collapsedProjectIds.has(project.id)
              // 这个悬浮层是收起态的快速跳转入口，只列根对话；看板对话要展开
              // 侧栏才看得到，跟展开态的规则保持一致。
              const sessions =
                sessionTreeByProjectId.get(project.id)?.roots ??
                sessionsByProjectId.get(project.id) ??
                []
              return (
                <div key={project.id} className="mb-1">
                  <div className="flex items-center rounded-[8px] hover:bg-sidebar-item-hover">
                    <button
                      type="button"
                      onClick={() => {
                        onCollapsedProjectIdsChange((current) => {
                          const next = new Set(current)
                          if (next.has(project.id)) next.delete(project.id)
                          else next.add(project.id)
                          return next
                        })
                      }}
                      className="grid h-9 w-8 shrink-0 place-items-center text-muted-foreground"
                      title={expanded ? "收起历史对话" : "展开历史对话"}
                      aria-label={expanded ? "收起历史对话" : "展开历史对话"}
                    >
                      <ChevronRight
                        size={14}
                        className={expanded ? "rotate-90 transition-transform" : "transition-transform"}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenChange(false)
                        navigate(factoryProjectPath(project.id))
                      }}
                      className="flex h-9 min-w-0 flex-1 items-center gap-2 pr-2 text-left"
                      title={project.name}
                    >
                      <span className="grid h-6 w-6 shrink-0 place-items-center text-muted-foreground">
                        {expanded ? <FolderOpen size={16} /> : <Folder size={16} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {project.name}
                      </span>
                      <InvitedProjectBadge
                        project={project}
                        currentUserId={currentUserId}
                        size="sm"
                      />
                    </button>
                  </div>
                  {expanded ? (
                    <div className="ml-4 border-l border-sidebar-border pl-3">
                      {sessions.length > 0 ? (
                        sessions.map((session) => (
                          <button
                            key={session.session_id}
                            type="button"
                            onClick={() => {
                              onOpenChange(false)
                              openSessionRow(project.id, session)
                            }}
                            className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
                            title={getSessionTitle(session)}
                          >
                            {isEliteDesignSession(session) ? (
                              <WandSparkles size={12} className="shrink-0" />
                            ) : (
                              <MessageSquare size={12} className="shrink-0" />
                            )}
                            <span className="min-w-0 flex-1 truncate">{getSessionTitle(session)}</span>
                          </button>
                        ))
                      ) : isSessionsLoading(project.id) ? (
                        <p className="px-2 py-2 text-xs text-muted-foreground">正在加载对话…</p>
                      ) : (
                        <p className="px-2 py-2 text-xs text-muted-foreground">暂无历史对话</p>
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
