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
import { useMemo, useState } from "react"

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
    <div className="space-y-4 p-5">
      {files.map((file) => (
        <section key={file.path} className="overflow-hidden rounded-xl border bg-white">
          <div className="flex items-center gap-2 border-b bg-slate-50 px-4 py-2 font-mono text-xs font-semibold">
            <FileText size={13} /> {file.path}
          </div>
          <table className="w-full table-fixed border-collapse font-mono text-xs leading-5">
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
                    <td className="whitespace-pre-wrap break-words px-2">{row.content || " "}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  )
}

export function ProjectChangesPanel({
  project,
  initialChangeId = null,
  viewMode = "review",
}: ProjectChangesPanelProps) {
  const projectId = project ? String(project.id) : ""
  const queryClient = useQueryClient()
  const [search, setSearch] = useState("")
  const changesQuery = useQuery({
    queryKey: ["agent-board", "changes", projectId],
    queryFn: () => fetchProjectChanges(projectId),
    enabled: !!projectId,
    refetchInterval: 10_000,
  })
  const changes = changesQuery.data?.items ?? []
  const active = changes.find((item) => item.id === initialChangeId) ?? changes[0] ?? null
  const diffQuery = useQuery({
    queryKey: ["agent-board", "change-diff", projectId, active?.id, active?.revision, active?.head_sha],
    queryFn: () =>
      fetchProjectChangeDiff(projectId, active!.task_id, active!.revision, active!.head_sha),
    enabled: viewMode === "review" && !!active,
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

  if (viewMode === "list") {
    const term = search.trim().toLowerCase()
    const visible = term
      ? changes.filter((item) => `${item.task_title} ${item.branch} #${item.task_id}`.toLowerCase().includes(term))
      : changes
    return (
      <div className="h-full overflow-auto bg-[hsl(var(--background))]">
        <header className="sticky top-0 z-10 flex items-center justify-between border-b bg-[hsl(var(--background))] px-5 py-3">
          <div>
            <h2 className="text-lg font-extrabold">代码变更</h2>
            <p className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
              本地代码源 · {changesQuery.data?.default_branch ?? "main"}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="relative">
              <Search className="absolute left-3 top-2.5 text-slate-400" size={14} />
              <input className="h-9 rounded-lg border pl-8 pr-3 text-sm" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索变更" />
            </label>
            <Button variant="outline" size="icon" onClick={() => void changesQuery.refetch()}>
              <RefreshCw size={15} className={changesQuery.isFetching ? "animate-spin" : ""} />
            </Button>
          </div>
        </header>
        {!visible.length ? (
          <EmptyPane title="暂无代码变更" description="后台智能体 push 任务分支后，冻结 revision 会出现在这里。" />
        ) : (
          visible.map((change) => (
            <a key={change.id} href={`/p/${projectId}/changes/${change.id}`} className="flex items-center gap-4 border-b px-5 py-4 hover:bg-[hsl(var(--muted))]/40">
              <GitPullRequest className="shrink-0 text-emerald-600" size={20} />
              <div className="min-w-0 flex-1">
                <strong className="truncate text-sm">{change.task_title}</strong>
                <div className="mt-2 flex items-center gap-2 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                  <span>{change.branch}</span><ArrowRight size={12} /><span>main</span>
                  <span>revision {change.revision}</span>
                </div>
              </div>
              <span className={`rounded-md px-2.5 py-1 text-xs font-semibold ${lifecycleClass(change)}`}>
                {lifecycleLabel(change)}
              </span>
            </a>
          ))
        )}
      </div>
    )
  }

  if (!active) return <EmptyPane title="未找到代码变更" description="该任务尚未交付冻结 revision。" />
  const busy = mergeMutation.isPending || closeMutation.isPending || restoreMutation.isPending
  const actionError = mergeMutation.error ?? closeMutation.error ?? restoreMutation.error
  return (
    <div className="flex h-full min-h-0 flex-col bg-[#fbfbfc]">
      <header className="shrink-0 border-b bg-white px-6 py-5">
        <div className="flex items-start justify-between gap-5">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-semibold">{active.task_title}</h2>
              <span className={`rounded-md px-2.5 py-1 text-xs font-semibold ${lifecycleClass(active)}`}>
                {lifecycleLabel(active)}
              </span>
            </div>
            <div className="mt-3 flex items-center gap-2 font-mono text-xs text-[hsl(var(--muted-foreground))]">
              <GitBranch size={13} /> {active.branch}<ArrowRight size={12} />main
              <span>revision {active.revision}</span>
              <span title={active.head_sha}>{active.head_sha.slice(0, 10)}</span>
            </div>
          </div>
          <div className="flex gap-2">
            {active.lifecycle === "closed" ? (
              <Button variant="outline" disabled={busy} onClick={() => restoreMutation.mutate(active.task_id)}>
                <RotateCcw size={14} /> 恢复变更
              </Button>
            ) : active.lifecycle === "review" ? (
              <>
                <Button variant="outline" disabled={busy} onClick={() => closeMutation.mutate(active)}>
                  <X size={14} /> 关闭
                </Button>
                <Button disabled={busy || active.task_status !== "review"} onClick={() => mergeMutation.mutate(active)}>
                  {mergeMutation.isPending ? <Loader2 className="animate-spin" size={14} /> : <Check size={14} />}
                  {active.merge_requested ? "重新通知主智能体" : "请求主智能体合并"}
                </Button>
              </>
            ) : null}
          </div>
        </div>
        {active.mergeability !== "clean" && active.lifecycle === "review" ? (
          <div className="mt-4 flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <AlertTriangle size={14} />
            {active.mergeability === "conflict" ? "与最新 main 存在冲突，主智能体需要评审并处理。" : "暂时无法确定是否可直接合并。"}
          </div>
        ) : null}
        {actionError ? <p className="mt-3 text-xs text-red-600">{String(actionError)}</p> : null}
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_260px]">
        <main className="min-h-0 overflow-auto">
          {diffQuery.isLoading ? (
            <div className="flex items-center gap-2 p-6 text-sm"><Loader2 className="animate-spin" size={15} />加载冻结差异...</div>
          ) : diffQuery.error ? (
            <div className="p-6 text-sm text-red-600">{String(diffQuery.error)}</div>
          ) : (
            <DiffViewer diff={diffQuery.data ?? ""} />
          )}
        </main>
        <aside className="overflow-auto border-l bg-white p-5">
          <div className="text-xs font-semibold text-[hsl(var(--muted-foreground))]">提交记录</div>
          <div className="mt-3 space-y-3">
            {active.commits.map((commit) => (
              <div key={commit.sha} className="rounded-lg border p-3 text-xs">
                <div className="flex items-center gap-2 font-medium"><GitCommit size={13} />{commit.message}</div>
                <div className="mt-2 font-mono text-[hsl(var(--muted-foreground))]">{commit.sha.slice(0, 10)}</div>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  )
}
