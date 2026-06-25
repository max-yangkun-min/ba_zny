import {
  fetchProjectPullRequestDiff,
  fetchProjectPullRequests,
  mergeProjectPullRequest,
  type AgentBoardPullRequest,
} from "@/pages/agent-board-api"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ExternalLink,
  FileText,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"

interface ProjectChangesPanelProps {
  project: { id: number; gitea_repo?: string } | null
  initialPullNumber?: number | null
  onRequestAgentMerge?: (pr: AgentBoardPullRequest) => void
  viewMode?: "list" | "review"
}

type ChangesView = "pulls" | "commits" | "branches"

function formatRelativeTime(value: string) {
  const date = Date.parse(value)
  if (!Number.isFinite(date)) return ""
  const diff = Date.now() - date
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < hour) return `${Math.max(1, Math.round(diff / minute))} 分钟前`
  if (diff < day) return `${Math.round(diff / hour)} 小时前`
  return `${Math.round(diff / day)} 天前`
}

function statusLabel(pr: AgentBoardPullRequest) {
  if (pr.state === "merged") return "已合并"
  if (pr.state === "open") return "待评审"
  return "已关闭"
}

function statusClass(pr: AgentBoardPullRequest) {
  if (pr.state === "merged") return "bg-slate-100 text-slate-600 ring-slate-200"
  if (pr.state === "open") return "bg-emerald-100 text-emerald-700 ring-emerald-200"
  return "bg-amber-100 text-amber-700 ring-amber-200"
}

function displayChangeText(text: string) {
  return text
    .replace(/拉取请求/g, "变更请求")
    .replace(/Gitea/g, "代码托管")
    .replace(/\bin_review\b/g, "待确认")
}

type DiffRow = {
  kind: "context" | "add" | "del" | "hunk"
  oldLine: number | null
  newLine: number | null
  content: string
}

interface DiffFile {
  path: string
  rows: DiffRow[]
}

interface DiffFileSummary {
  path: string
  additions: number
  deletions: number
}

function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = []
  let current: DiffFile | null = null
  let oldLine = 0
  let newLine = 0

  const ensureFile = () => {
    if (!current) {
      current = { path: "代码变更", rows: [] }
      files.push(current)
    }
    return current
  }

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const nextPath = line.match(/ b\/(.+)$/)?.[1] ?? "代码变更"
      current = { path: nextPath, rows: [] }
      files.push(current)
      continue
    }
    if (line.startsWith("+++ b/")) {
      ensureFile().path = line.slice(6)
      continue
    }
    if (line.startsWith("--- ") || line.startsWith("index ") || line.startsWith("new file ") || line.startsWith("deleted file ")) {
      continue
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      ensureFile().rows.push({ kind: "hunk", oldLine: null, newLine: null, content: line })
      continue
    }
    if (!current) continue
    if (line.startsWith("+")) {
      current.rows.push({ kind: "add", oldLine: null, newLine, content: line.slice(1) })
      newLine += 1
      continue
    }
    if (line.startsWith("-")) {
      current.rows.push({ kind: "del", oldLine, newLine: null, content: line.slice(1) })
      oldLine += 1
      continue
    }
    current.rows.push({
      kind: "context",
      oldLine,
      newLine,
      content: line.startsWith(" ") ? line.slice(1) : line,
    })
    oldLine += 1
    newLine += 1
  }

  return files.filter((file) => file.rows.length > 0)
}

function summarizeDiffFiles(diff: string): DiffFileSummary[] {
  return parseUnifiedDiff(diff).map((file) => ({
    path: file.path,
    additions: file.rows.filter((row) => row.kind === "add").length,
    deletions: file.rows.filter((row) => row.kind === "del").length,
  }))
}

function getDiffStats(files: DiffFileSummary[]) {
  return files.reduce(
    (stats, file) => ({
      additions: stats.additions + file.additions,
      deletions: stats.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  )
}

function DiffViewer({ diff }: { diff: string }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff])
  if (files.length === 0) {
    return <EmptyPane icon={GitCommit} title="暂无差异" description="该变更请求暂时没有可展示的代码差异。" />
  }
  return (
    <div className="h-full overflow-auto bg-slate-50 p-4">
      <div className="space-y-4">
        {files.map((file, index) => (
          <section key={file.path} id={`pr-file-${index}`} className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-200 bg-slate-100 px-4 py-2 font-mono text-xs font-semibold text-slate-700">
              {file.path}
            </div>
            <table className="w-full table-fixed border-collapse font-mono text-[12px] leading-5">
              <colgroup>
                <col className="w-14" />
                <col className="w-8" />
                <col />
              </colgroup>
              <tbody>
                {file.rows.map((row, index) => {
                  if (row.kind === "hunk") {
                    return (
                      <tr key={`${file.path}-${index}`} className="bg-sky-50 text-sky-700">
                        <td colSpan={3} className="px-4 py-1 font-semibold">
                          {row.content}
                        </td>
                      </tr>
                    )
                  }
                  const rowBg =
                    row.kind === "add" ? "bg-emerald-50" : row.kind === "del" ? "bg-rose-50" : "bg-white"
                  const lineNumber = row.kind === "del" ? row.oldLine : row.newLine
                  const marker = row.kind === "add" ? "+" : row.kind === "del" ? "-" : ""
                  const markerClass = row.kind === "add" ? "text-emerald-600" : row.kind === "del" ? "text-rose-500" : "text-slate-300"
                  const textClass = row.kind === "add" ? "text-emerald-950" : row.kind === "del" ? "text-rose-950" : "text-slate-800"
                  return (
                    <tr key={`${file.path}-${index}`} className={rowBg}>
                      <td className="w-14 select-none border-r border-slate-100 px-2 text-right text-slate-400">
                        {lineNumber ?? ""}
                      </td>
                      <td className={`w-8 select-none px-2 text-center font-semibold ${markerClass}`}>
                        {marker}
                      </td>
                      <td className={`whitespace-pre-wrap break-words px-2 ${textClass}`}>
                        {row.content || " "}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </div>
  )
}

function EmptyPane({ icon: Icon, title, description }: { icon: typeof GitPullRequest; title: string; description: string }) {
  return (
    <div className="grid h-full place-items-center p-8 text-center">
      <div>
        <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
          <Icon size={22} />
        </div>
        <h3 className="mt-4 font-bold">{title}</h3>
        <p className="mt-2 max-w-sm text-sm leading-6 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}

export function ProjectChangesPanel({
  project,
  initialPullNumber = null,
  onRequestAgentMerge,
  viewMode = "review",
}: ProjectChangesPanelProps) {
  const queryClient = useQueryClient()
  const projectId = project?.id ? String(project.id) : ""
  const [view, setView] = useState<ChangesView>("pulls")
  const [activeNumber, setActiveNumber] = useState<number | null>(initialPullNumber)
  const [searchTerm, setSearchTerm] = useState("")

  useEffect(() => {
    setActiveNumber(initialPullNumber)
  }, [initialPullNumber])

  const prsQuery = useQuery({
    queryKey: ["agent-board", "pull-requests", projectId],
    queryFn: () => fetchProjectPullRequests(projectId),
    enabled: !!projectId,
    refetchInterval: 10_000,
  })
  const prs = prsQuery.data?.items ?? []
  const defaultBranch = prsQuery.data?.default_branch || "main"
  const openPrs = prs.filter((item) => item.state === "open")
  const mergedPrs = prs.filter((item) => item.state === "merged")
  const normalizedSearchTerm = searchTerm.trim().toLowerCase()
  const visiblePrs = normalizedSearchTerm
    ? prs.filter((item) =>
        [
          item.title,
          item.author,
          item.assignee_name,
          item.head_branch,
          item.base_branch,
          item.task_title,
          item.task_id ? `#${item.task_id}` : "",
          `!${item.number}`,
        ]
          .join(" ")
          .toLowerCase()
          .includes(normalizedSearchTerm),
      )
    : prs
  const activePr = useMemo(() => {
    const selected = prs.find((item) => item.number === activeNumber) ?? null
    if (initialPullNumber) return selected
    return selected ?? openPrs[0] ?? prs[0] ?? null
  }, [activeNumber, initialPullNumber, openPrs, prs])

  const diffQuery = useQuery({
    queryKey: ["agent-board", "pull-request-diff", projectId, activePr?.number],
    queryFn: () => fetchProjectPullRequestDiff(projectId, activePr!.number),
    enabled: viewMode === "review" && !!projectId && !!activePr,
  })

  const mergeMutation = useMutation({
    mutationFn: (number: number) => mergeProjectPullRequest(projectId, number),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "pull-requests", projectId] })
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
      await queryClient.invalidateQueries({ queryKey: ["agent-board", "repo-sync", projectId] })
    },
  })

  if (!project) {
    return <EmptyPane icon={GitPullRequest} title="项目加载中" description="正在读取项目代码变更。" />
  }

  const mergeBlockMessage =
    activePr?.state !== "open"
      ? ""
      : activePr.task_status !== "in_review"
        ? "只有关联任务处于“待确认”的变更请求才能合并。"
        : activePr.mergeable === false
          ? "这个变更请求当前不能自动合并，通常是和 main 有冲突。请让智能体先更新分支并解决冲突。"
          : activePr.mergeable == null
            ? "代码托管还在计算这个变更请求是否可合并，请稍后刷新。"
            : ""
  const canMerge = activePr?.state === "open" && activePr.task_status === "in_review" && activePr.mergeable === true
  const needsAgentMerge = activePr?.state === "open" && activePr.task_status === "in_review" && activePr.mergeable === false
  const diffFileSummaries = diffQuery.data ? summarizeDiffFiles(diffQuery.data) : []
  const diffStats = getDiffStats(diffFileSummaries)

  if (viewMode === "list") {
    return (
      <PanelGroup direction="horizontal" className="h-full min-h-0 bg-[hsl(var(--background))]">
        <Panel defaultSize={18} minSize={12}>
        <aside className="h-full min-h-0 border-r border-[hsl(var(--border))] bg-[#fbfbfc] p-4">
          <div className="mb-5">
            <h2 className="text-[18px] font-extrabold">代码变更</h2>
            <p className="mt-1 truncate font-mono text-xs text-[hsl(var(--muted-foreground))]">
              {project.gitea_repo || "未绑定仓库"}
            </p>
          </div>
          <div className="space-y-1">
            <button
              type="button"
              onClick={() => setView("pulls")}
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-semibold ${
                view === "pulls"
                  ? "bg-[#efeffe] text-[#5b5bd6]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
              }`}
            >
              <span className="inline-flex items-center gap-2">
                <GitPullRequest size={16} /> 变更请求
              </span>
              <span className="rounded-full bg-white px-2 py-0.5 text-xs">{openPrs.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setView("commits")}
              className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold ${
                view === "commits"
                  ? "bg-[#efeffe] text-[#5b5bd6]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
              }`}
            >
              <GitCommit size={16} /> 提交记录
            </button>
            <button
              type="button"
              onClick={() => setView("branches")}
              className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold ${
                view === "branches"
                  ? "bg-[#efeffe] text-[#5b5bd6]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
              }`}
            >
              <GitBranch size={16} /> 分支
            </button>
          </div>
          <div className="mt-8 text-xs text-[hsl(var(--muted-foreground))]">
            <div className="mb-2 font-semibold text-[hsl(var(--foreground))]">默认分支</div>
            <div className="inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 font-mono ring-1 ring-[hsl(var(--border))]">
              <GitBranch size={13} /> {defaultBranch}
            </div>
          </div>
        </aside>
        </Panel>

        <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />

        <Panel minSize={30}>
        {view !== "pulls" ? (
          <EmptyPane
            icon={view === "commits" ? GitCommit : GitBranch}
            title="即将接入"
            description="这里会承载提交记录和分支管理。当前先聚焦安全合并变更请求。"
          />
        ) : (
          <main className="min-h-0">
            <section className="h-full min-h-0 overflow-auto">
              <div className="sticky top-0 z-10 flex h-12 items-center justify-between gap-4 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-5">
                <div className="flex items-center gap-4 text-sm font-semibold">
                  <span className="inline-flex items-center gap-2 text-emerald-700">
                    <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" /> 待评审 {openPrs.length}
                  </span>
                  <span className="text-[hsl(var(--muted-foreground))]">已合并 {mergedPrs.length}</span>
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  <label className="relative block w-[260px] max-w-[36vw]">
                    <Search
                      size={14}
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]"
                    />
                    <input
                      type="search"
                      value={searchTerm}
                      onChange={(event) => setSearchTerm(event.target.value)}
                      placeholder="搜索变更请求..."
                      className="h-8 w-full rounded-lg border border-[hsl(var(--border))] bg-white pl-8 pr-3 text-sm outline-none focus:border-[#5b5bd6] focus:ring-2 focus:ring-[#5b5bd6]/15"
                    />
                  </label>
                  <button
                    type="button"
                    className="grid h-8 w-8 place-items-center rounded-lg text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                    onClick={() => void prsQuery.refetch()}
                    title="刷新"
                  >
                    <RefreshCw size={15} className={prsQuery.isFetching ? "animate-spin" : ""} />
                  </button>
                </div>
              </div>
              {prsQuery.isLoading ? (
                <div className="flex items-center gap-2 p-5 text-sm text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={15} className="animate-spin" /> 加载变更请求...
                </div>
              ) : prs.length === 0 ? (
                <EmptyPane icon={GitPullRequest} title="暂无变更请求" description="后台任务完成后，会通过变更请求把代码交付回来。" />
              ) : visiblePrs.length === 0 ? (
                <EmptyPane icon={Search} title="没有匹配结果" description="换一个关键词，或清空搜索查看全部变更请求。" />
              ) : (
                <div>
                  {visiblePrs.map((pr) => (
                    <a
                      key={pr.number}
                      href={`/p/${projectId}/git/pulls/${pr.number}/files`}
                      className="flex items-center gap-4 border-b border-[hsl(var(--border))] px-5 py-4 text-left hover:bg-[hsl(var(--muted))]/40"
                    >
                      <GitPullRequest
                        className={pr.state === "open" ? "shrink-0 text-emerald-600" : "shrink-0 text-blue-600"}
                        size={20}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <strong className="truncate text-sm">{pr.title}</strong>
                          <span className="shrink-0 font-mono text-xs text-[hsl(var(--muted-foreground))]">!{pr.number}</span>
                          {pr.task_id ? (
                            <span className="shrink-0 rounded-md bg-[#efeffe] px-1.5 py-0.5 text-xs text-[#5b5bd6] ring-1 ring-[#dcdcfb]">
                              关联 #{pr.task_id}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                          <span>{pr.assignee_name || pr.author || "智能体"}</span>
                          <span className="font-mono">{pr.head_branch}</span>
                          <ArrowRight size={12} />
                          <span className="font-mono">{pr.base_branch}</span>
                          <span>{formatRelativeTime(pr.updated_at || pr.created_at)}</span>
                        </div>
                      </div>
                      <span className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-semibold ring-1 ${statusClass(pr)}`}>
                        {statusLabel(pr)}
                      </span>
                    </a>
                  ))}
                </div>
              )}
            </section>
          </main>
        )}
        </Panel>
      </PanelGroup>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
      {!activePr && prsQuery.isLoading ? (
        <div className="flex items-center gap-2 p-5 text-sm text-[hsl(var(--muted-foreground))]">
          <Loader2 size={15} className="animate-spin" /> 加载变更请求...
        </div>
      ) : !activePr ? (
        <EmptyPane icon={GitPullRequest} title="未找到变更请求" description="这个地址对应的变更请求不存在或已经不可访问。" />
      ) : (
        <>
          <header className="shrink-0 border-b border-[hsl(var(--border))] px-6 py-5">
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
              <span>{project.gitea_repo || "当前项目"}</span>
              <span>/</span>
              <span>变更请求</span>
              <span>/</span>
              <span className="font-mono">!{activePr.number}</span>
            </div>
            <div className="flex items-start justify-between gap-5">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h2 className="min-w-0 truncate text-xl font-semibold tracking-normal text-[hsl(var(--foreground))]">
                    {activePr.title}
                  </h2>
                  <span className={`rounded-md px-2.5 py-1 text-xs font-semibold ring-1 ${statusClass(activePr)}`}>
                    {statusLabel(activePr)}
                  </span>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                  <span>{activePr.assignee_name || activePr.author || "智能体"} 提交了变更</span>
                  <span className="font-mono">{activePr.head_branch}</span>
                  <ArrowRight size={12} />
                  <span className="font-mono">{activePr.base_branch}</span>
                  {activePr.task_id ? (
                    <span className="rounded-md bg-[#efeffe] px-2 py-0.5 text-[#5b5bd6] ring-1 ring-[#dcdcfb]">
                      关联卡片 #{activePr.task_id}
                    </span>
                  ) : null}
                  <span>{formatRelativeTime(activePr.updated_at || activePr.created_at)}</span>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                {activePr.url ? (
                  <Button asChild variant="outline" size="sm" className="text-xs">
                    <a href={activePr.url} target="_blank" rel="noreferrer">
                      <ExternalLink size={13} /> 查看代码托管
                    </a>
                  </Button>
                ) : null}
                {needsAgentMerge ? (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="sm"
                          className="text-xs font-bold"
                          onClick={() => activePr && onRequestAgentMerge?.(activePr)}
                        >
                          <GitPullRequest size={13} />
                          让智能体合并
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" align="end">
                        当前有冲突，只能通过智能体合并
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                ) : (
                  <Button
                    type="button"
                    disabled={!canMerge || mergeMutation.isPending}
                    size="sm"
                    className="bg-emerald-600 text-xs font-bold text-white hover:bg-emerald-700"
                    onClick={() => {
                      if (window.confirm(`确认合并变更请求 !${activePr.number} 到 ${activePr.base_branch}？`)) {
                        mergeMutation.mutate(activePr.number)
                      }
                    }}
                  >
                    {mergeMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                    合并并完成卡片
                  </Button>
                )}
              </div>
            </div>
            {mergeBlockMessage ? (
              <div className="mt-3 flex items-center gap-2 rounded-lg bg-[hsl(var(--muted))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))] ring-1 ring-[hsl(var(--border))]">
                <AlertTriangle size={14} /> {mergeBlockMessage}
              </div>
            ) : null}
            {mergeMutation.error ? (
              <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 ring-1 ring-red-200">
                {mergeMutation.error instanceof Error ? mergeMutation.error.message : "合并失败"}
              </div>
            ) : null}
            <div className="mt-5 flex items-center gap-6 text-xs">
              <span className="pb-2 text-[hsl(var(--muted-foreground))]">对话</span>
              <span className="pb-2 text-[hsl(var(--muted-foreground))]">提交</span>
              <span className="border-b-2 border-[#5b5bd6] pb-2 font-semibold text-[hsl(var(--foreground))]">
                文件改动
              </span>
              <span className="ml-auto flex items-center gap-2 font-mono text-xs">
                <span className="text-emerald-600">+{diffStats.additions}</span>
                <span className="text-red-600">-{diffStats.deletions}</span>
              </span>
            </div>
          </header>

          <PanelGroup direction="horizontal" className="min-h-0 flex-1">
            <Panel defaultSize={20} minSize={12}>
            <aside className="flex h-full flex-col border-r border-[hsl(var(--border))] bg-[#fbfbfc]">
              <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-4">
                <span className="text-xs font-semibold text-[hsl(var(--foreground))]">改动文件</span>
                <span className="font-mono text-[11px] text-[hsl(var(--muted-foreground))]">
                  {diffFileSummaries.length}
                </span>
                <button
                  type="button"
                  className="ml-auto grid h-7 w-7 place-items-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                  onClick={() => void diffQuery.refetch()}
                  title="刷新"
                >
                  <RefreshCw size={13} className={diffQuery.isFetching ? "animate-spin" : ""} />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-auto p-2">
                {diffQuery.isLoading ? (
                  <div className="flex items-center gap-2 px-2 py-3 text-xs text-[hsl(var(--muted-foreground))]">
                    <Loader2 size={13} className="animate-spin" /> 加载文件...
                  </div>
                ) : diffFileSummaries.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[hsl(var(--border))] px-3 py-8 text-center text-xs text-[hsl(var(--muted-foreground))]">
                    暂无改动文件
                  </div>
                ) : (
                  <div className="space-y-1">
                    {diffFileSummaries.map((file, index) => (
                      <a
                        key={file.path}
                        href={`#pr-file-${index}`}
                        className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs ${
                          index === 0
                            ? "bg-[#efeffe] text-[#3730a3]"
                            : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))]"
                        }`}
                      >
                        <FileText size={13} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
                        <span className="shrink-0 font-mono text-[10px] text-emerald-600">+{file.additions}</span>
                      </a>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2 border-t border-[hsl(var(--border))] px-4 py-3 font-mono text-[11px]">
                <span className="text-emerald-600">+{diffStats.additions}</span>
                <span className="text-red-600">-{diffStats.deletions}</span>
                <span className="font-sans text-[hsl(var(--muted-foreground))]">· {diffFileSummaries.length} 个文件</span>
              </div>
            </aside>
            </Panel>

            <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />

            <Panel minSize={30}>
            <main className="h-full min-h-0 overflow-auto bg-[#fbfbfc]">
              <div className="space-y-4 p-5">
                <section className="rounded-[10px] border border-[hsl(var(--border))] bg-white p-4">
                  <div className="mb-3 flex items-center gap-2">
                    <span className="text-[11px] font-semibold uppercase text-[hsl(var(--muted-foreground))]">
                      变更说明
                    </span>
                    <span className="text-[11px] text-[hsl(var(--muted-foreground))]">由智能体提交</span>
                  </div>
                  <div className="text-sm font-semibold text-[hsl(var(--foreground))]">
                    {displayChangeText(activePr.task_title || activePr.title)}
                  </div>
                  <div className="mt-2 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
                    这次变更来自卡片 {activePr.task_id ? `#${activePr.task_id}` : "任务"}，请重点检查文件改动是否满足交付要求。
                  </div>
                </section>
                {diffQuery.isLoading ? (
                  <div className="flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-white p-5 text-sm text-[hsl(var(--muted-foreground))]">
                    <Loader2 size={15} className="animate-spin" /> 加载代码差异...
                  </div>
                ) : diffQuery.data ? (
                  <DiffViewer diff={diffQuery.data} />
                ) : (
                  <EmptyPane icon={GitCommit} title="暂无差异" description="该变更请求暂时没有可展示的代码差异。" />
                )}
              </div>
            </main>
            </Panel>

            <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring))/0.6] data-[resize-handle-active]:bg-[hsl(var(--ring))]" />

            <Panel defaultSize={18} minSize={12}>
            <aside className="h-full overflow-auto border-l border-[hsl(var(--border))] bg-[#fbfbfc] px-4 py-5">
              <div className="text-[11px] font-semibold uppercase text-[hsl(var(--muted-foreground))]">评审状态</div>
              <div className="mt-3 rounded-lg border border-[hsl(var(--border))] bg-white p-3 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                {canMerge
                  ? "当前可以合并。合并后，关联卡片会进入完成状态。"
                  : mergeBlockMessage || "请检查文件改动后再决定是否合并。"}
              </div>
              <div className="mt-5 text-[11px] font-semibold uppercase text-[hsl(var(--muted-foreground))]">默认分支</div>
              <div className="mt-2 inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 font-mono text-xs ring-1 ring-[hsl(var(--border))]">
                <GitBranch size={13} /> {defaultBranch}
              </div>
            </aside>
            </Panel>
          </PanelGroup>
        </>
      )}
    </div>
  )
}
