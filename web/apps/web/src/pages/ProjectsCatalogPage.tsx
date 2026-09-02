import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Folder, Pin, Plus, Search } from "lucide-react"
import { useLocation } from "wouter"
import {
  fetchFactoryProjects,
  formatProjectTime,
  projectSearchText,
  projectSlug,
  type FactoryProject,
} from "@/lib/factory-projects"
import { factoryProjectPath } from "@/lib/factory-project-navigation"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"

/**
 * 项目页：软件工厂项目的精简只读列表。定位是"看到手头有哪些项目、点一下进去"，
 * 创建、模板、任务看板这些留在软件工厂本体。刻意不拉每个项目的任务列表
 * （那是 N 次请求），所以没有任务数/评审数/运行状态——项目表的 status 字段
 * 目前恒为 pending（建项目时写死、无更新路径），真实状态由任务推导，别用它。
 */
export function ProjectsCatalogPage() {
  const {
    isCompactScreen,
    sidebarMode,
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  return (
    <UnifiedShell
      variant="inner"
      showHeader={false}
      // 窄屏传实时 sidebarMode 的理由同 KnowledgeBasesPage。
      sidebarMode={isCompactScreen ? sidebarMode : desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="h-full min-w-0 overflow-y-auto bg-[hsl(var(--background))]">
        <div className="mx-auto max-w-5xl px-8 py-9">
          <ProjectsCatalogContent />
        </div>
      </main>
    </UnifiedShell>
  )
}

export function ProjectsCatalogContent() {
  const [, navigate] = useLocation()
  const [keyword, setKeyword] = useState("")
  const query = useQuery({
    queryKey: ["agent-board", "projects"],
    queryFn: fetchFactoryProjects,
  })

  const projects = useMemo(() => {
    const items = [...(query.data ?? [])]
    items.sort((a, b) => {
      if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1
      return (b.created_at || "").localeCompare(a.created_at || "")
    })
    const trimmed = keyword.trim().toLowerCase()
    if (!trimmed) return items
    return items.filter((project) => projectSearchText(project).includes(trimmed))
  }, [query.data, keyword])

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3 sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2.5">
            <h1 className="text-[22px] font-semibold text-[hsl(var(--foreground))]">项目</h1>
            {query.data ? (
              <span className="rounded-full bg-[hsl(var(--muted))] px-2.5 py-0.5 text-[12px] text-[hsl(var(--muted-foreground))]">
                共 {query.data.length} 个
              </span>
            ) : null}
          </div>
          <p className="text-[13px] text-[hsl(var(--muted-foreground))]">
            软件工厂里的项目，点一个继续推进
          </p>
        </div>
        <div className="order-last flex w-full items-center gap-2 rounded-[10px] border border-[hsl(var(--swf-border-strong))] bg-[hsl(var(--card))] px-3 py-2 sm:order-none sm:w-auto">
          <Search size={14} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索项目"
            className="w-full bg-transparent text-[13px] text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] sm:w-36"
          />
        </div>
        <button
          type="button"
          onClick={() => navigate("/projects/new")}
          className="flex shrink-0 items-center gap-1.5 rounded-[10px] bg-[hsl(var(--primary))] px-3.5 py-2 text-[13px] text-[hsl(var(--primary-foreground))]"
        >
          <Plus size={14} aria-hidden="true" />
          新建项目
        </button>
      </div>

      {query.isPending ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <div
              key={`project-skeleton-${index}`}
              className="h-[132px] animate-pulse rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
              aria-hidden="true"
            />
          ))}
        </div>
      ) : query.isError ? (
        <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
          <p>项目列表暂时无法读取</p>
          <button
            type="button"
            onClick={() => void query.refetch()}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-[hsl(var(--foreground))]"
          >
            重试
          </button>
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[hsl(var(--swf-border-strong))] px-6 py-14 text-center">
          <Folder size={22} className="mx-auto text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
          <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">
            {keyword.trim() ? "没有匹配的项目" : "还没有项目"}
          </p>
          <p className="mt-1 text-[13px] text-[hsl(var(--muted-foreground))]">
            {keyword.trim() ? "换个关键词试试" : "点右上角新建，让智能体帮你把想法做成应用"}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              onOpen={() => navigate(factoryProjectPath(project.id))}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function ProjectCard({ project, onOpen }: { project: FactoryProject; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`打开项目「${project.name}」`}
      className="group flex flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-[18px] text-left transition-colors hover:border-[hsl(var(--swf-border-strong))] hover:bg-[hsl(var(--accent)/0.4)]"
    >
      <div className="flex w-full items-center gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[hsl(var(--muted))]">
          <Folder size={17} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
            {project.name}
          </span>
          <span className="block truncate font-mono text-[11px] text-[hsl(var(--swf-disabled-foreground))]">
            {projectSlug(project)}
          </span>
        </span>
      </div>
      <p className="line-clamp-2 min-h-[2.5em] w-full text-[13px] leading-relaxed text-[hsl(var(--muted-foreground))]">
        {project.description.trim() || "暂无项目描述"}
      </p>
      <div className="flex w-full items-center gap-2 text-[12px] text-[hsl(var(--muted-foreground))]">
        {project.is_favorite ? (
          <span className="flex items-center gap-1">
            <Pin size={11} aria-hidden="true" />
            置顶
          </span>
        ) : null}
        <span className="ml-auto text-[hsl(var(--swf-disabled-foreground))]">
          {formatProjectTime(project.created_at)}
        </span>
      </div>
    </button>
  )
}
