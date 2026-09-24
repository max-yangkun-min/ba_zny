import type { appDevTemplatesApi } from "@/agent"
import { isEliteDesignSession } from "@/lib/design-sessions"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Folder, Search, WandSparkles, X } from "lucide-react"
import { useState } from "react"
import { InvitedProjectBadge } from "./InvitedProjectBadge"
import { FactorySearchResultsLoading } from "./sidebar-loading"
import { projectInitial, type SidebarProject, type SidebarSession } from "./session-tree"

type TemplateSummary = Awaited<ReturnType<typeof appDevTemplatesApi.list>>["items"][number]

interface SidebarSearchProps {
  projects: SidebarProject[]
  sessionsByProjectId: Map<number, SidebarSession[]>
  templates: TemplateSummary[]
  /** 项目、模板或会话列表还在首次加载 */
  sourcesLoading: boolean
  currentUserId?: string
  getSessionTitle: (session: SidebarSession) => string
  onOpenProject: (projectId: number) => void
  onOpenSession: (projectId: number, session: SidebarSession) => void
  onOpenTemplate: (templateId: string) => void
}

export function SidebarSearchDialog({
  open,
  onOpenChange,
  ...props
}: SidebarSearchProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="top-[12vh] flex max-h-[68vh] w-full max-w-[620px] translate-y-0 flex-col gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">搜索项目、对话和模板</DialogTitle>
        {/* 关闭时弹窗内容整体卸载，下次打开搜索词自然是空的 */}
        <SidebarSearchBody {...props} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

function SidebarSearchBody({
  projects,
  sessionsByProjectId,
  templates,
  sourcesLoading,
  currentUserId,
  getSessionTitle,
  onOpenProject,
  onOpenSession,
  onOpenTemplate,
  onClose,
}: SidebarSearchProps & { onClose: () => void }) {
  const [searchQuery, setSearchQuery] = useState("")
  const normalizedSearch = searchQuery.trim().toLowerCase()
  const searchProjectResults = projects.filter((project) =>
    !normalizedSearch || `${project.name} ${project.description}`.toLowerCase().includes(normalizedSearch),
  )
  const searchTemplateResults = templates.filter((template) =>
    !normalizedSearch ||
    `${template.title} ${template.summary} ${template.category.label}`.toLowerCase().includes(normalizedSearch),
  )
  const searchSessionResults = projects
    .flatMap((project) =>
      (sessionsByProjectId.get(project.id) ?? [])
        .filter((session) => !normalizedSearch || getSessionTitle(session).toLowerCase().includes(normalizedSearch))
        .map((session) => ({ project, session })),
    )
    .sort((a, b) => Date.parse(b.session.created_at) - Date.parse(a.session.created_at))
  const searchResultsLoading =
    searchProjectResults.length === 0 &&
    searchTemplateResults.length === 0 &&
    searchSessionResults.length === 0 &&
    sourcesLoading

  return (
    <>
      <div className="flex items-center gap-3 border-b border-border px-5 py-4">
        <Search size={18} className="text-muted-foreground" />
        <input
          // biome-ignore lint/a11y/noAutofocus: search dialog should be ready for typing
          autoFocus
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="搜索项目、对话和模板…"
          className="min-w-0 flex-1 bg-transparent text-[15px] outline-none"
        />
        <button type="button" onClick={onClose} className="grid h-7 w-7 place-items-center rounded-[8px] hover:bg-accent">
          <X size={16} />
        </button>
      </div>
      <div className="min-h-0 overflow-y-auto p-3">
          {searchResultsLoading ? (
            <FactorySearchResultsLoading />
          ) : null}
          {!searchResultsLoading && searchProjectResults.length === 0 && searchSessionResults.length === 0 && searchTemplateResults.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">没有匹配的项目、对话或模板</p>
          ) : null}
          {searchProjectResults.length > 0 ? (
            <div className="mb-3">
              <div className="px-3 pb-1 text-xs font-semibold text-muted-foreground">项目</div>
              {searchProjectResults.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => {
                    onClose()
                    onOpenProject(project.id)
                  }}
                  className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-accent"
                >
                  <span className="grid h-7 w-7 place-items-center text-muted-foreground">
                    <Folder size={18} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{project.name}</span>
                  <InvitedProjectBadge project={project} currentUserId={currentUserId} size="sm" />
                </button>
              ))}
            </div>
          ) : null}
          {searchSessionResults.length > 0 ? (
            <div>
              <div className="px-3 pb-1 text-xs font-semibold text-muted-foreground">对话</div>
          {searchSessionResults.map(({ project, session }) => (
            <button
              key={`${project.id}:${session.session_id}`}
              type="button"
              onClick={() => {
                onClose()
                onOpenSession(project.id, session)
              }}
              className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-accent"
            >
              <span className="grid h-7 w-7 place-items-center text-muted-foreground">
                {isEliteDesignSession(session) ? (
                  <WandSparkles size={18} />
                ) : (
                  <Folder size={18} />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{getSessionTitle(session)}</span>
                <span className="block truncate text-xs text-muted-foreground">{project.name}</span>
              </span>
            </button>
          ))}
            </div>
          ) : null}
          {searchTemplateResults.length > 0 ? (
            <div>
              <div className="px-3 pb-1 text-xs font-semibold text-muted-foreground">模板</div>
              {searchTemplateResults.map((template) => (
                <button
                  key={template.id}
                  type="button"
                  onClick={() => {
                    onClose()
                    onOpenTemplate(template.id)
                  }}
                  className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2.5 text-left hover:bg-accent"
                >
                  <span className="grid h-7 w-7 place-items-center rounded-[8px] bg-muted text-xs font-semibold text-foreground">
                    {projectInitial(template.title)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{template.title}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {template.summary || template.category.label}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
    </>
  )
}
