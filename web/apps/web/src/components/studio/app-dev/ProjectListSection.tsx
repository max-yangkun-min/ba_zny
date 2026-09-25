import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import { type FactoryProject, projectSearchText, projectSlug } from "@/lib/factory-projects"
import {
  CheckCircle2,
  Download,
  Folder,
  Info,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Search,
  Trash2,
} from "lucide-react"
import { useMemo, useState } from "react"
import { ProjectGridLoading } from "./factory-loading"
import type { ProjectTaskSummary } from "@/components/agent-board/api/types"
import { countOpenTasks, countTasks, formatRelativeTime, summarizeTasks } from "./project-summary"

type ProjectAction = (project: FactoryProject) => void

/** 「项目」页：统计、搜索排序工具条、项目卡片网格。卡片操作菜单的开合只在这里管。 */
export function ProjectListSection({
  projects,
  loading,
  error,
  taskSummaryByProjectId,
  currentUserId,
  onlineProjectIds,
  onOpenProject,
  onCreate,
  onImport,
  onRename,
  onExport,
  onInfo,
  onTogglePin,
  onDelete,
}: {
  projects: FactoryProject[]
  loading: boolean
  error: boolean
  taskSummaryByProjectId: Map<number, ProjectTaskSummary>
  currentUserId?: string
  onlineProjectIds: Set<string>
  onOpenProject: (projectId: number) => void
  onCreate: () => void
  onImport: () => void
  onRename: ProjectAction
  onExport: ProjectAction
  onInfo: ProjectAction
  onTogglePin: ProjectAction
  onDelete: ProjectAction
}) {
  const [query, setQuery] = useState("")
  const [sortBy, setSortBy] = useState<"created" | "name">("created")
  const [openMenuProjectId, setOpenMenuProjectId] = useState<number | null>(null)

  const closeMenuThen = (action: ProjectAction, project: FactoryProject) => {
    setOpenMenuProjectId(null)
    action(project)
  }

  const visibleProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const filtered = keyword
      ? projects.filter((project) => projectSearchText(project).includes(keyword))
      : projects

    // 置顶的项目永远排在最前，排序方式只决定其余项目之间的次序。
    return [...filtered].sort((a, b) => {
      if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
      if (sortBy === "name") return a.name.localeCompare(b.name, "zh-CN")
      return Date.parse(b.created_at) - Date.parse(a.created_at)
    })
  }, [projects, query, sortBy])

  const runningProjects = projects.filter((project) => project.status === "running").length
  const reviewCount = projects.reduce(
    (sum, project) => sum + (taskSummaryByProjectId.get(project.id)?.review ?? 0),
    0,
  )

  return (
    <section id="factory-projects-section" className="factory-projects-section min-h-full scroll-mt-4 bg-background px-6 py-6">
      <div className="factory-projects-header mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-xl font-semibold tracking-normal text-foreground">项目</h2>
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
              {reviewCount} 个变更待评审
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
          <button
            type="button"
            onClick={onImport}
            className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-[8px] border border-border bg-card px-4 text-sm font-medium text-secondary-foreground hover:bg-accent"
          >
            <Download size={16} />
            导入项目
          </button>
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
        <EmptyProjects onCreate={onCreate} />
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
              menuOpen={openMenuProjectId === project.id}
              onOpen={() => onOpenProject(project.id)}
              onMenuOpenChange={(open) => setOpenMenuProjectId(open ? project.id : null)}
              onRename={() => closeMenuThen(onRename, project)}
              onExportProject={() => closeMenuThen(onExport, project)}
              onInfo={() => closeMenuThen(onInfo, project)}
              onPinToggle={() => closeMenuThen(onTogglePin, project)}
              onDelete={() => closeMenuThen(onDelete, project)}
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
  menuOpen,
  onOpen,
  onMenuOpenChange,
  onRename,
  onExportProject,
  onInfo,
  onPinToggle,
  onDelete,
}: {
  project: FactoryProject
  taskSummary: ProjectTaskSummary | undefined
  currentUserId?: string
  isOnline: boolean
  menuOpen: boolean
  onOpen: () => void
  onMenuOpenChange: (open: boolean) => void
  onRename: () => void
  onExportProject: () => void
  onInfo: () => void
  onPinToggle: () => void
  onDelete: () => void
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
              onPinToggle()
            }}
            className={`grid h-7 w-7 place-items-center rounded-full transition focus-visible:outline-none ${
              project.is_favorite
                ? "bg-muted text-foreground opacity-100"
                : "text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 hover:bg-accent hover:text-foreground hover:opacity-100 group-hover:opacity-100"
            }`}
          >
            <Pin size={16} fill={project.is_favorite ? "currentColor" : "none"} />
          </button>
          <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`${project.name} 项目操作`}
                onClick={(event) => event.stopPropagation()}
                className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground opacity-70 transition hover:bg-accent hover:text-accent-foreground hover:opacity-100 focus-visible:bg-accent focus-visible:outline-none group-hover:opacity-100 data-[state=open]:bg-accent data-[state=open]:opacity-100"
              >
                <MoreHorizontal size={16} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="min-w-36">
              <DropdownMenuItem onSelect={onRename}>
                <Pencil size={14} />
                重命名
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onExportProject}>
                <Download size={14} />
                导出项目
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onInfo}>
                <Info size={14} />
                信息
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onPinToggle}>
                <Pin size={14} fill={project.is_favorite ? "currentColor" : "none"} />
                {project.is_favorite ? "取消置顶" : "置顶项目"}
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 size={14} />
                删除项目
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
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
