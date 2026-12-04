import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import { type FactoryProject, projectSearchText, projectSlug } from "@/lib/factory-projects"
import {
  CheckCircle2,
  Folder,
  Pin,
  Plus,
  Search,
} from "lucide-react"
import { useMemo, useState } from "react"
import { ProjectGridLoading } from "./factory-loading"
import type { ProjectTaskSummary } from "@/components/agent-board/api/types"
import { countOpenTasks, countTasks, formatRelativeTime, summarizeTasks } from "./project-summary"

import { type ProjectAction, ProjectActionsMenu } from "./ProjectActionsMenu"

export function ProjectListSection({
  projects,
  loading,
  error,
  taskSummaryByProjectId,
  currentUserId,
  onlineProjectIds,
  onOpenProject,
  onCreate,
  pinnedOnly,
  onOpenAll,
  onProjectAction,
}: {
  projects: FactoryProject[]
  loading: boolean
  error: boolean
  taskSummaryByProjectId: Map<number, ProjectTaskSummary>
  currentUserId?: string
  onlineProjectIds: Set<string>
  onOpenProject: (projectId: number) => void
  onCreate: () => void
  pinnedOnly: boolean
  onOpenAll: () => void
  onProjectAction: (action: ProjectAction, project: FactoryProject) => void
}) {
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<"created" | "name">("created")
  const visibleProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const filtered = keyword
      ? projects.filter((project) => projectSearchText(project).includes(keyword))
      : projects

    return [...filtered].sort((a, b) => {
      if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
      if (sortBy === "name") return a.name.localeCompare(b.name, "zh-CN")
      return Date.parse(b.created_at) - Date.parse(a.created_at)
    })
  }, [projects, query, sortBy])

  const runningProjects = projects.filter((project) => project.status === "running").length
  const endedCount = projects.reduce(
    (sum, project) => sum + (taskSummaryByProjectId.get(project.id)?.ended ?? 0),
    0,
  )

  return (
    <section id="factory-projects-section" className="factory-projects-section min-h-full scroll-mt-4 bg-background px-6 py-6">
      <div className="factory-projects-header mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-xl font-semibold tracking-normal text-foreground">{pinnedOnly ? "置顶项目" : "项目"}</h2>
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-sm font-semibold text-muted-foreground">
              共 {projects.length} 个
            </span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[hsl(var(--swf-warning))]" />
              {runningProjects} 个智能体进行中
            </span>
            <span className="text-border">·</span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[hsl(var(--swf-success))]" />
              {endedCount} 个任务已结束
            </span>
          </div>
        </div>

        <div className="factory-projects-toolbar flex flex-wrap items-center gap-2.5">
          <label className="factory-project-search flex h-9 w-[280px] max-w-full items-center gap-2.5 rounded-[8px] border border-input bg-card px-3 text-sm text-muted-foreground focus-within:border-primary">
            <Search size={16} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索项目..."
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>
          <Select
            value={sortBy}
            onValueChange={(value) => setSortBy(value as "created" | "name")}
          >
            <SelectTrigger className="!h-9 min-w-[100px] rounded-[8px] border-input bg-card px-3 text-sm text-muted-foreground focus-visible:border-primary [&_svg]:ml-1.5">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="created">最新创建</SelectItem>
              <SelectItem value="name">项目名称</SelectItem>
            </SelectContent>
          </Select>
          {pinnedOnly ? (
            <button type="button" onClick={onOpenAll} className="h-9 rounded-[8px] border border-border px-4 text-sm hover:bg-accent">
              全部项目
            </button>
          ) : null}
          <button
            type="button"
            onClick={onCreate}
            className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            <Plus size={16} />
            新建项目
          </button>
        </div>
      </div>

      {loading ? <ProjectGridLoading /> : null}
      {error ? (
        <div className="rounded-[12px] border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          项目列表加载失败。
        </div>
      ) : null}
      {!loading && !error && visibleProjects.length === 0 ? (
        pinnedOnly && projects.length === 0 ? (
          <p className="rounded-[12px] border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">暂无置顶项目</p>
        ) : <EmptyProjects onCreate={onCreate} />
      ) : null}
      {visibleProjects.length > 0 ? (
        <div className="factory-project-grid grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {visibleProjects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              taskSummary={taskSummaryByProjectId.get(project.id)}
              currentUserId={currentUserId}
              isOnline={onlineProjectIds.has(String(project.id))}
              onOpen={() => onOpenProject(project.id)}
              onAction={(action) => onProjectAction(action, project)}
            />
          ))}
        </div>
      ) : null}
    </section>
  )
}

function ProjectCard({
  project,
  taskSummary,
  currentUserId,
  isOnline,
  onOpen,
  onAction,
}: {
  project: FactoryProject
  taskSummary: ProjectTaskSummary | undefined
  currentUserId?: string
  isOnline: boolean
  onOpen: () => void
  onAction: (action: ProjectAction) => void
}) {
  const summary = summarizeTasks(taskSummary, project)
  const taskCount = countTasks(taskSummary)
  const openTasks = countOpenTasks(taskSummary)
  const badgeLabel = summary.label.includes("待评审") ? summary.label : openTasks > 0 ? `${openTasks} 个进行中` : summary.label
  return (
    <article
      className="factory-project-card group relative flex min-h-[180px] flex-col rounded-[12px] border border-border bg-card p-5 text-left outline-none transition focus-within:border-primary"
    >
      <button type="button" aria-label={`打开${project.name}`} onClick={onOpen} className="absolute inset-0 z-0 rounded-[12px]" />
      <div className="pointer-events-none relative z-10 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[8px] bg-muted text-muted-foreground">
            <Folder size={18} />
          </span>
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 truncate text-sm font-semibold text-foreground">
              <span className="truncate">{project.name}</span>
              {isOnline ? (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[hsl(var(--swf-success))]"
                  title="已部署到 Blade OS 且在线"
                />
              ) : null}
            </h2>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{projectSlug(project)}</p>
            {project.user_id && project.user_id !== currentUserId ? (
              <span
                className="mt-1 inline-flex items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                title={`项目创建者：${project.owner_display_name ?? project.owner_username ?? project.user_id}`}
              >
                创建者：{project.owner_display_name ?? project.owner_username ?? "他人"}
              </span>
            ) : null}
          </div>
        </div>
        <div className="pointer-events-auto relative flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={project.is_favorite ? `取消置顶${project.name}` : `置顶${project.name}`}
            title={project.is_favorite ? "取消置顶" : "置顶项目"}
            onClick={(event) => {
              event.stopPropagation()
              onAction("pin")
            }}
            className={`grid h-7 w-7 place-items-center rounded-full transition focus-visible:outline-none ${
              project.is_favorite
                ? "bg-muted text-foreground opacity-100"
                : "text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 hover:bg-accent hover:text-foreground hover:opacity-100 group-hover:opacity-100"
            }`}
          >
            <Pin size={16} fill={project.is_favorite ? "currentColor" : "none"} />
          </button>
          <ProjectActionsMenu
            project={project}
            currentUserId={currentUserId}
            onAction={onAction}
            className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent data-[state=open]:bg-accent"
          />
        </div>
      </div>

      <p className="pointer-events-none relative z-10 mt-4 line-clamp-2 min-h-[2.5rem] text-sm leading-relaxed text-muted-foreground">
        {project.description || "暂无项目描述。"}
      </p>

      <div className="pointer-events-none relative z-10 mt-auto border-t border-border pt-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className={`rounded-[8px] border px-2 py-0.5 text-xs font-medium ${summary.className}`}>
              {badgeLabel}
            </span>
            <span className="text-xs text-muted-foreground">{taskCount} 个任务</span>
          </div>
          <span className="text-xs text-muted-foreground">{formatRelativeTime(project.created_at)}</span>
        </div>
      </div>
    </article>
  )
}

function EmptyProjects({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex min-h-[360px] flex-col items-center justify-center rounded-[16px] border border-dashed border-border bg-muted/30 text-center">
      <CheckCircle2 size={36} className="text-muted-foreground" />
      <h2 className="mt-4 text-xl font-semibold text-foreground">暂无项目</h2>
      <button
        type="button"
        onClick={onCreate}
        className="mt-5 inline-flex h-11 items-center gap-2 rounded-[12px] bg-primary px-5 text-base font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]"
      >
        <Plus size={18} />
        新建项目
      </button>
    </div>
  )
}
