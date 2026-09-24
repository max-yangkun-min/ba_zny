import type { PublishedApp } from "@/agent"
import { fetchProjectMembers } from "@/components/agent-board/api/projects"
import type { AgentBoardProject, AgentBoardSession, BoardTask, GitStatus } from "@/components/agent-board/api/types"
import { factoryProjectSessionPath } from "@/lib/factory-project-navigation"
import { queryKeys } from "@/lib/query-keys"
import { copyToClipboard } from "@/lib/utils"
import { useQuery } from "@tanstack/react-query"
import {
  CalendarDays,
  ChevronRight,
  Copy,
  Files,
  FolderGit2,
  GitBranch,
  LayoutGrid,
  Loader2,
  MessageSquare,
  PanelLeft,
  Plus,
  Rocket,
  Users,
} from "lucide-react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { buildProjectHomeStats, getRepositoryState } from "./project-home-model"

export function ProjectOverview({
  project,
  currentUserId,
  sessions,
  sessionsLoading,
  sessionsError,
  tasks,
  tasksLoading,
  tasksError,
  publishedApps,
  publishedAppsLoading,
  publishedAppsError,
  gitStatus,
  gitStatusLoading,
  gitStatusError,
  creatingConversation,
  onCreateConversation,
  onOpenSidebar,
}: {
  project: AgentBoardProject
  currentUserId?: string
  sessions: AgentBoardSession[]
  sessionsLoading: boolean
  sessionsError: boolean
  tasks: BoardTask[]
  tasksLoading: boolean
  tasksError: boolean
  publishedApps: PublishedApp[]
  publishedAppsLoading: boolean
  publishedAppsError: boolean
  gitStatus?: GitStatus
  gitStatusLoading: boolean
  gitStatusError: boolean
  creatingConversation: boolean
  onCreateConversation: () => Promise<void>
  onOpenSidebar: () => void
}) {
  const [, navigate] = useLocation()
  const stats = buildProjectHomeStats({
    sessions,
    tasks,
    publishedApps,
    gitChanges: gitStatus?.changes ?? [],
    gitChangeTotal: gitStatus?.total_count,
  })
  const myTodoCount =
    tasks.filter(
      (task) =>
        task.assignee_type === "user" &&
        task.assignee_user_id === currentUserId &&
        task.status === "todo" &&
        !task.session_id,
    ).length +
    tasks.filter(
      (task) => task.status === "review" && task.origin_owner_user_id === currentUserId,
    ).length
  const membersQuery = useQuery({
    queryKey: queryKeys.agentBoard.members(project.id),
    queryFn: () => fetchProjectMembers(project.id),
  })
  const memberCount = membersQuery.data?.length ?? 0
  const repositoryState = getRepositoryState({
    loading: gitStatusLoading,
    error: gitStatusError,
    isGit: gitStatus?.is_git,
    hasRemote: gitStatus?.has_project_repo,
  })
  // 「项目对话」显示项目里全部对话数量（与左侧列表一致，含各成员的对话）。
  const conversationCount = sessions.length
  // 「继续最近一次对话」跳到「我的」最近一次对话，而不是项目里别人的最近对话。
  const myLatestSession = [...sessions]
    .filter((s) => s.owner_user_id === currentUserId)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]

  const requestConversation = () => {
    void (async () => {
      try {
        await onCreateConversation()
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "创建对话失败，请重试")
      }
    })()
  }

  const openLatestConversation = () => {
    if (sessionsLoading || sessionsError) return
    if (!myLatestSession) {
      requestConversation()
      return
    }
    navigate(
      factoryProjectSessionPath(project.id, myLatestSession.session_id, {
        focus: "start",
      }),
    )
  }

  const copyRepositoryUrl = async () => {
    const url = gitStatus?.remote_url?.trim()
    if (!url) return
    try {
      if (!(await copyToClipboard(url))) throw new Error("clipboard unavailable")
      toast.success("Git 地址已复制")
    } catch {
      toast.error("复制失败，请手动选择地址")
    }
  }

  return (
    <main className="min-w-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-[1500px] px-4 py-5 sm:px-6 lg:px-8 lg:py-8">
        <section className="relative overflow-hidden rounded-[16px] border border-border bg-card p-6 sm:p-8">
          <div className="absolute -right-20 -top-24 h-64 w-64 rounded-full bg-[hsl(var(--swf-surface-active))] blur-3xl" />
          <div className="relative">
            <div className="mb-5 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={onOpenSidebar}
                className="grid h-10 w-10 place-items-center rounded-[12px] border border-border bg-card/80 text-foreground min-[1025px]:hidden"
                aria-label="打开项目列表"
                title="打开项目列表"
              >
                <PanelLeft size={18} />
              </button>
              <span className="rounded-full border border-border bg-card/70 px-3 py-1 text-xs font-semibold text-foreground">
                项目首页
              </span>
            </div>

            <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
              <div className="min-w-0">
                <div className="mb-4 grid h-14 w-14 place-items-center rounded-[12px] bg-primary text-2xl font-semibold text-primary-foreground">
                  {Array.from(project.name.trim())[0] ?? "项"}
                </div>
                <h1 className="break-words text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
                  {project.name}
                </h1>
                <p className="mt-3 max-w-3xl text-base leading-7 text-muted-foreground">
                  {project.description || "还没有项目说明，可以在后续对话中逐步完善项目目标和范围。"}
                </p>
              </div>
              <button
                type="button"
                disabled={creatingConversation}
                onClick={requestConversation}
                className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-[12px] bg-primary px-5 text-sm font-semibold text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))] disabled:cursor-wait disabled:opacity-60"
              >
                {creatingConversation ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Plus size={18} />
                )}
                {creatingConversation ? "正在创建对话" : "新建对话"}
              </button>
            </div>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <ProjectMetricCard
            icon={MessageSquare}
            label="项目对话"
            value={sessionsLoading ? "…" : sessionsError ? "—" : conversationCount}
            description={
              sessionsLoading
                ? "正在读取项目对话"
                : sessionsError
                ? "项目对话暂时无法读取"
                : myLatestSession
                  ? "继续最近一次对话"
                  : "开始第一次对话"
            }
            tone="blue"
            onClick={openLatestConversation}
            disabled={sessionsLoading || sessionsError}
          />
          <ProjectMetricCard
            icon={LayoutGrid}
            label="项目任务"
            value={tasksLoading ? "…" : tasksError ? "—" : stats.taskCount}
            description={
              tasksError
                ? "项目任务暂时无法读取"
                : stats.runningTaskCount > 0
                ? `${stats.runningTaskCount} 个任务进行中`
                : "查看项目任务安排"
            }
            tone="violet"
            onClick={() => navigate(`/p/${project.id}/tasks`)}
            badge={
              myTodoCount > 0
                ? {
                    label: `${myTodoCount} 待办`,
                    onClick: () => navigate(`/p/${project.id}/tasks/my-todos`),
                  }
                : undefined
            }
          />
          <ProjectMetricCard
            icon={Rocket}
            label="运行中的应用"
            value={
              publishedAppsLoading ? "…" : publishedAppsError ? "—" : stats.runningAppCount
            }
            description={publishedAppsError ? "发布状态暂时无法读取" : "查看预览与发布"}
            tone="emerald"
            onClick={() => navigate(`/p/${project.id}/publish`)}
          />
          <ProjectMetricCard
            icon={GitBranch}
            label="待确认文件"
            value={gitStatusLoading ? "…" : gitStatusError ? "—" : stats.gitChangeCount}
            description={gitStatusError ? "Git 状态暂时无法读取" : "查看项目文件变更"}
            tone="amber"
            onClick={() => navigate(`/p/${project.id}/git`)}
          />
        </section>

        <section className="mt-6 grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,0.65fr)]">
          <div className="rounded-[12px] border border-border bg-card p-6">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-[12px] bg-muted text-foreground">
                <FolderGit2 size={20} />
              </span>
              <div>
                <h2 className="text-base font-semibold">Git 仓库</h2>
                <p className="text-sm text-muted-foreground">
                  项目代码的版本来源
                </p>
              </div>
            </div>

            <div className="mt-5 rounded-[12px] border border-border bg-muted/35 p-4">
              {repositoryState === "loading" ? (
                <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 size={16} className="animate-spin" />
                  正在读取 Git 信息…
                </span>
              ) : null}
              {repositoryState === "error" ? (
                <p className="text-sm text-[hsl(var(--swf-danger))]">
                  Git 信息暂时无法读取，请稍后重试。
                </p>
              ) : null}
              {repositoryState === "not_git" ? (
                <div>
                  <p className="font-medium">当前项目尚未启用 Git</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    仍然可以继续对话和编辑项目文件。
                  </p>
                </div>
              ) : null}
              {repositoryState === "local" ? (
                <div>
                  <p className="font-medium">本地 Git 仓库</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    尚未关联远端 Git 地址。
                  </p>
                </div>
              ) : null}
              {repositoryState === "remote" ? (
                <div>
                  <div className="flex items-start gap-3">
                    <code className="min-w-0 flex-1 break-all text-sm leading-6 text-foreground">
                      {gitStatus?.remote_url}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyRepositoryUrl()}
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-border bg-background text-muted-foreground hover:text-foreground"
                      title="复制 Git 地址"
                      aria-label="复制 Git 地址"
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {gitStatus?.is_git ? (
              <div className="mt-4 flex flex-wrap gap-2 text-sm">
                <span className="rounded-[8px] border border-border px-3 py-1.5">
                  当前分支：<strong>{gitStatus.branch || "HEAD"}</strong>
                </span>
                <span className="rounded-[8px] border border-border px-3 py-1.5">
                  待确认文件：
                  <strong>{gitStatus.total_count ?? gitStatus.changes.length}</strong>
                </span>
              </div>
            ) : null}
          </div>

          <div className="rounded-[12px] border border-border bg-card p-6">
            <h2 className="text-base font-semibold">项目资料</h2>
            <dl className="mt-5 space-y-5">
              <div>
                <dt className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <Files size={14} />
                  工作目录
                </dt>
                <dd className="mt-2 break-all rounded-[8px] bg-muted/45 px-3 py-2 font-mono text-sm">
                  {project.workspace_path}
                </dd>
              </div>
              <div>
                <dt className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <CalendarDays size={14} />
                  创建时间
                </dt>
                <dd className="mt-2 text-sm font-medium">
                  {new Intl.DateTimeFormat("zh-CN", {
                    dateStyle: "long",
                    timeStyle: "short",
                  }).format(new Date(project.created_at))}
                </dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => navigate(`/p/${project.id}/members`)}
            className="group flex items-start gap-4 rounded-[12px] border border-border bg-card p-6 text-left transition hover:border-[hsl(var(--swf-border-strong))]"
          >
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[12px] bg-muted text-foreground">
              <Users size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2">
                <span className="text-base font-semibold text-foreground">
                  项目成员
                </span>
                <ChevronRight
                  size={18}
                  className="shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                />
              </span>
              <span className="mt-1 block text-sm text-muted-foreground">
                {membersQuery.isLoading
                  ? "正在读取成员…"
                  : `${memberCount} 位成员 · 添加或移除协作成员`}
              </span>
            </span>
          </button>
        </section>
      </div>

    </main>
  )
}

function ProjectMetricCard({
  icon: Icon,
  label,
  value,
  description,
  tone,
  onClick,
  badge,
  disabled = false,
}: {
  icon: typeof MessageSquare
  label: string
  value: string | number
  description: string
  tone: "blue" | "violet" | "emerald" | "amber"
  onClick: () => void
  badge?: {
    label: string
    onClick: () => void
  }
  disabled?: boolean
}) {
  const toneClass = {
    blue: "bg-muted text-foreground",
    violet: "bg-muted text-foreground",
    emerald: "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    amber: "bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
  }[tone]

  return (
    <div className="relative rounded-[12px] border border-border bg-card transition hover:border-border">
      {badge ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            badge.onClick()
          }}
          className="absolute right-4 top-4 z-10 rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]"
        >
          {badge.label}
        </button>
      ) : null}
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="group block w-full rounded-[12px] p-5 text-left transition disabled:cursor-not-allowed disabled:opacity-70"
      >
        <span className={`grid h-10 w-10 place-items-center rounded-[12px] ${toneClass}`}>
          <Icon size={20} />
        </span>
        <span className="mt-4 block text-3xl font-semibold tabular-nums">{value}</span>
        <span className="mt-1 block text-sm font-semibold">{label}</span>
        <span className="mt-2 flex items-center gap-1 text-xs text-muted-foreground group-hover:text-foreground dark:group-hover:text-muted-foreground">
          {description}
          <ChevronRight size={14} />
        </span>
      </button>
    </div>
  )
}
