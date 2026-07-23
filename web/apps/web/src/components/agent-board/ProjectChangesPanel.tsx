import { Button } from "@/components/ui/button"
import {
  closeProjectChange,
  fetchProjectChangeDiff,
  fetchProjectChanges,
  requestProjectChangeMerge,
  restoreProjectChange,
  type AgentBoardChange,
} from "@/pages/agent-board-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  FileText,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useLocation } from "wouter"

interface ProjectChangesPanelProps {
  project: { id: number } | null
  initialChangeId?: number | null
  viewMode?: "list" | "review"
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

const CODE_FONT_FAMILY =
  'Consolas, ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Microsoft YaHei", monospace'

function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = []
  let current: DiffFile | null = null
  let oldLine = 0
  let newLine = 0
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = { path: line.match(/ b\/(.+)$/)?.[1] ?? "代码变更", rows: [] }
      files.push(current)
      continue
    }
    if (line.startsWith("+++ b/") && current) {
      current.path = line.slice(6)
      continue
    }
    if (!current || line.startsWith("--- ") || line.startsWith("index ")) continue
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      current.rows.push({ kind: "hunk", oldLine: null, newLine: null, content: line })
    } else if (line.startsWith("+")) {
      current.rows.push({ kind: "add", oldLine: null, newLine, content: line.slice(1) })
      newLine += 1
    } else if (line.startsWith("-")) {
      current.rows.push({ kind: "del", oldLine, newLine: null, content: line.slice(1) })
      oldLine += 1
    } else {
      current.rows.push({
        kind: "context",
        oldLine,
        newLine,
        content: line.startsWith(" ") ? line.slice(1) : line,
      })
      oldLine += 1
      newLine += 1
    }
  }
  return files.filter((file) => file.rows.length > 0)
}

function lifecycleLabel(change: AgentBoardChange) {
  if (change.lifecycle === "merged") return "已合并"
  if (change.lifecycle === "closed") return "已关闭"
  if (change.merge_requested) return "等待主智能体"
  return "待评审"
}

function lifecycleClass(change: AgentBoardChange) {
  if (change.lifecycle === "merged") return "bg-blue-100 text-blue-700"
  if (change.lifecycle === "closed") return "bg-slate-100 text-slate-600"
  return "bg-emerald-100 text-emerald-700"
}

function EmptyPane({ title, description }: { title: string; description: string }) {
  return (
    <div className="grid h-full place-items-center p-8 text-center">
      <div>
        <GitPullRequest className="mx-auto text-[hsl(var(--muted-foreground))]" size={28} />
        <h3 className="mt-4 font-bold">{title}</h3>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}

function DiffViewer({ diff }: { diff: string }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff])
  if (!files.length) return <EmptyPane title="暂无差异" description="冻结 revision 中没有文件改动。" />
  return (
    <div className="space-y-4 p-4">
      {files.map((file) => (
        <section key={file.path} className="overflow-hidden rounded-lg border bg-white">
          <div className="flex items-center gap-2 border-b bg-slate-50 px-4 py-2 font-mono text-xs font-semibold">
            <FileText size={13} /> {file.path}
          </div>
          <div className="overflow-x-auto">
            <table
              className="w-max min-w-full border-collapse text-[13px] leading-5"
              style={{ fontFamily: CODE_FONT_FAMILY }}
            >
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
                        <td colSpan={3} className="px-4 py-1">{row.content}</td>
                      </tr>
                    )
                  }
                  const added = row.kind === "add"
                  const deleted = row.kind === "del"
                  return (
                    <tr key={`${file.path}-${index}`} className={added ? "bg-emerald-50" : deleted ? "bg-rose-50" : "bg-white"}>
                      <td className="border-r px-2 text-right text-slate-400">
                        {deleted ? row.oldLine : row.newLine}
                      </td>
                      <td className={added ? "text-center text-emerald-600" : deleted ? "text-center text-rose-600" : ""}>
                        {added ? "+" : deleted ? "-" : ""}
                      </td>
                      <td className="whitespace-pre px-2 pr-6">{row.content || " "}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  )
}

export function ProjectChangesPanel({
  project,
  initialChangeId = null,
}: ProjectChangesPanelProps) {
  const projectId = project ? String(project.id) : ""
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const [search, setSearch] = useState("")
  const changesQuery = useQuery({
    queryKey: ["agent-board", "changes", projectId],
    queryFn: () => fetchProjectChanges(projectId),
    enabled: !!projectId,
    refetchInterval: 10_000,
  })
  const changes = useMemo(
    () => [...(changesQuery.data?.items ?? [])].sort((a, b) => {
      const deliveryDelta = Date.parse(b.delivered_at) - Date.parse(a.delivered_at)
      return deliveryDelta || b.revision - a.revision
    }),
    [changesQuery.data?.items],
  )
  const [selectedChangeId, setSelectedChangeId] = useState<number | null>(initialChangeId)
  const [detailOpen, setDetailOpen] = useState(Boolean(initialChangeId))
  const openChange = (changeId: number) => {
    setSelectedChangeId(changeId)
    setDetailOpen(true)
    navigate(`/p/${projectId}/changes/${changeId}`)
  }
  const closeDetail = () => {
    setDetailOpen(false)
    navigate(`/p/${projectId}/changes`)
  }
  useEffect(() => {
    if (!initialChangeId) {
      setSelectedChangeId(null)
      setDetailOpen(false)
      return
    }
    setSelectedChangeId(initialChangeId)
    setDetailOpen(true)
  }, [initialChangeId])
  const active = changes.find((item) => item.id === selectedChangeId) ?? changes[0] ?? null
  const diffQuery = useQuery({
    queryKey: ["agent-board", "change-diff", projectId, active?.id, active?.revision, active?.head_sha],
    queryFn: () =>
      fetchProjectChangeDiff(projectId, active!.task_id, active!.revision, active!.head_sha),
    enabled: detailOpen && !!active,
  })
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["agent-board", "changes", projectId] })
    await queryClient.invalidateQueries({ queryKey: ["agent-board", "board-tasks", projectId] })
  }
  const mergeMutation = useMutation({
    mutationFn: (change: AgentBoardChange) =>
      requestProjectChangeMerge(projectId, change.task_id, change.revision, change.head_sha),
    onSuccess: refresh,
  })
  const closeMutation = useMutation({
    mutationFn: (change: AgentBoardChange) =>
      closeProjectChange(projectId, change.task_id, change.revision, change.head_sha),
    onSuccess: refresh,
  })
  const restoreMutation = useMutation({
    mutationFn: (taskId: number) => restoreProjectChange(projectId, taskId),
    onSuccess: refresh,
  })

  if (!project || changesQuery.isLoading) {
    return <EmptyPane title="正在读取代码变更" description="正在从本地 Git 代码源构建评审视图。" />
  }

  const term = search.trim().toLowerCase()
  const visible = term
    ? changes.filter((item) => `${item.task_title} ${item.branch} #${item.task_id}`.toLowerCase().includes(term))
    : changes
  const busy = mergeMutation.isPending || closeMutation.isPending || restoreMutation.isPending
  const actionError = mergeMutation.error ?? closeMutation.error ?? restoreMutation.error

  if (!detailOpen) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[#f6f8fa]">
        <header className="shrink-0 border-b bg-white px-5 py-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">待确认修改</h2>
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                {changes.length} 条修改 · {changesQuery.data?.default_branch ?? "main"}
              </p>
            </div>
            <Button variant="outline" size="icon" onClick={() => void changesQuery.refetch()}>
              <RefreshCw size={14} className={changesQuery.isFetching ? "animate-spin" : ""} />
            </Button>
          </div>
          <label className="relative mt-3 block max-w-md">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={14} />
            <input
              className="h-9 w-full rounded-lg border bg-white pl-8 pr-3 text-sm outline-none focus:border-[hsl(var(--ring))]"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索修改"
            />
          </label>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {visible.length === 0 ? (
            <EmptyPane title="暂无修改记录" description="产生可确认的修改后，会按时间显示在这里。" />
          ) : (
            <div className="mx-auto max-w-5xl space-y-3">
              {visible.map((change) => (
                <article key={change.id} className="flex items-center gap-4 rounded-xl border bg-white px-4 py-4 shadow-sm">
                  <button
                    type="button"
                    onClick={() => openChange(change.id)}
                    className="flex min-w-0 flex-1 items-start gap-3 text-left"
                  >
                    <GitPullRequest
                      size={20}
                      className={`mt-0.5 shrink-0 ${change.lifecycle === "merged" ? "text-violet-600" : "text-emerald-600"}`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <strong className="truncate text-sm font-semibold">{change.task_title}</strong>
                        <span className={`rounded-md px-2 py-0.5 text-[10px] font-semibold ${lifecycleClass(change)}`}>
                          {lifecycleLabel(change)}
                        </span>
                      </span>
                      <span className="mt-2 flex flex-wrap items-center gap-2 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                        <span>#{change.task_id}</span>
                        <span>{change.branch}</span>
                        <ArrowRight size={12} />
                        <span>{changesQuery.data?.default_branch ?? "main"}</span>
                        <span>{new Date(change.delivered_at).toLocaleString("zh-CN")}</span>
                      </span>
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    {change.lifecycle === "closed" ? (
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => restoreMutation.mutate(change.task_id)}>
                        <RotateCcw size={13} /> 恢复
                      </Button>
                    ) : change.lifecycle === "review" ? (
                      <>
                        <Button variant="outline" size="sm" disabled={busy} onClick={() => closeMutation.mutate(change)}>
                          <X size={13} /> 关闭
                        </Button>
                        <Button size="sm" disabled={busy || change.task_status !== "review"} onClick={() => mergeMutation.mutate(change)}>
                          {mergeMutation.isPending ? <Loader2 className="animate-spin" size={13} /> : <Check size={13} />}
                          合并
                        </Button>
                      </>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          )}
          {actionError ? <p className="mx-auto mt-3 max-w-5xl text-xs text-red-600">{String(actionError)}</p> : null}
        </div>
      </div>
    )
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-[260px_minmax(0,1fr)] bg-[#fbfbfc]">
      <aside className="flex min-h-0 flex-col border-r bg-white">
        <div className="shrink-0 border-b px-3.5 py-3.5">
          <button
            type="button"
            onClick={closeDetail}
            className="mb-3 inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft size={14} />
            返回修改列表
          </button>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[15px] font-semibold">待确认修改</h2>
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                {changes.length} 条修改 · {changesQuery.data?.default_branch ?? "main"}
              </p>
            </div>
            <Button variant="outline" size="icon" onClick={() => void changesQuery.refetch()}>
              <RefreshCw size={14} className={changesQuery.isFetching ? "animate-spin" : ""} />
            </Button>
          </div>
          <label className="relative mt-3 block">
            <Search className="absolute left-3 top-2.5 text-slate-400" size={14} />
            <input
              className="h-8 w-full rounded-lg border bg-transparent pl-8 pr-3 text-xs outline-none focus:border-[hsl(var(--ring))]"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索修改"
            />
          </label>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {!visible.length ? (
            <div className="px-4 py-8 text-center text-sm text-[hsl(var(--muted-foreground))]">
              暂无修改记录
            </div>
          ) : visible.map((change) => {
            const selected = change.id === active?.id
            return (
              <button
                key={change.id}
                type="button"
                onClick={() => openChange(change.id)}
                className={`flex w-full items-start gap-2.5 border-b border-l-2 px-3 py-3 text-left transition-colors ${
                  selected ? "border-l-violet-500 bg-violet-50/70" : "border-l-transparent hover:bg-[hsl(var(--muted))]/40"
                }`}
              >
                <GitPullRequest
                  size={18}
                  className={`mt-0.5 shrink-0 ${change.lifecycle === "merged" ? "text-violet-600" : "text-emerald-600"}`}
                />
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-[13px] font-semibold leading-5">{change.task_title}</span>
                  <span className="mt-1.5 flex items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                    <span>#{change.task_id}</span>
                    <span>{new Date(change.delivered_at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                  </span>
                  <span className={`mt-2 inline-flex rounded-md px-2 py-0.5 text-[10px] font-semibold ${lifecycleClass(change)}`}>
                    {lifecycleLabel(change)}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </aside>

      <section className="min-h-0 min-w-0">
        {!active ? (
          <EmptyPane title="暂无修改记录" description="产生可确认的修改后，会按时间显示在左侧。" />
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            <header className="shrink-0 border-b bg-white px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-base font-semibold">{active.task_title}</h2>
                    <span className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-semibold ${lifecycleClass(active)}`}>
                      {lifecycleLabel(active)}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                    <GitBranch size={13} /> {active.branch}<ArrowRight size={12} />main
                    <span>revision {active.revision}</span>
                    <span title={active.head_sha}>{active.head_sha.slice(0, 10)}</span>
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  {active.lifecycle === "closed" ? (
                    <Button variant="outline" disabled={busy} onClick={() => restoreMutation.mutate(active.task_id)}>
                      <RotateCcw size={14} /> 恢复修改
                    </Button>
                  ) : active.lifecycle === "review" ? (
                    <>
                      <Button variant="outline" disabled={busy} onClick={() => closeMutation.mutate(active)}>
                        <X size={14} /> 关闭
                      </Button>
                      <Button disabled={busy || active.task_status !== "review"} onClick={() => mergeMutation.mutate(active)}>
                        {mergeMutation.isPending ? <Loader2 className="animate-spin" size={14} /> : <Check size={14} />}
                        {active.merge_requested ? "再次请求合并" : "请求合并"}
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
              {active.mergeability !== "clean" && active.lifecycle === "review" ? (
                <div className="mt-3 flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  <AlertTriangle size={14} />
                  {active.mergeability === "conflict" ? "与当前版本存在冲突，需要处理后才能合并。" : "暂时无法确定是否可直接合并。"}
                </div>
              ) : null}
              {actionError ? <p className="mt-3 text-xs text-red-600">{String(actionError)}</p> : null}
            </header>

            {active.commits.length > 0 ? (
              <div className="flex shrink-0 items-center gap-3 overflow-x-auto border-b bg-white px-5 py-2.5">
                <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-[hsl(var(--muted-foreground))]">
                  <GitCommit size={13} />
                  {active.commits.length} 次提交
                </span>
                {active.commits.map((commit) => (
                  <span
                    key={commit.sha}
                    className="inline-flex min-w-0 max-w-72 shrink-0 items-center gap-2 rounded-md bg-[hsl(var(--muted))]/55 px-2.5 py-1.5 text-xs"
                    title={commit.message}
                  >
                    <span className="truncate">{commit.message}</span>
                    <code className="shrink-0 text-[11px] text-[hsl(var(--muted-foreground))]">
                      {commit.sha.slice(0, 8)}
                    </code>
                  </span>
                ))}
              </div>
            ) : null}

            <main className="min-h-0 flex-1 overflow-auto bg-[#f6f8fa]">
              {diffQuery.isLoading ? (
                <div className="flex items-center gap-2 p-6 text-sm"><Loader2 className="animate-spin" size={15} />加载修改详情...</div>
              ) : diffQuery.error ? (
                <div className="p-6 text-sm text-red-600">{String(diffQuery.error)}</div>
              ) : (
                <DiffViewer diff={diffQuery.data ?? ""} />
              )}
            </main>
          </div>
        )}
      </section>
    </div>
  )
}
