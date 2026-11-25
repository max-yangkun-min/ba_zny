import { apiFetch } from "@/agent/api/client"
import { OptionSelect } from "@/components/settings/OptionSelect"
import { BladeApiError } from "@blade-hq/agent-client"
import { Button } from "@blade-hq/ui/components/button"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { Switch } from "@blade-hq/ui/composites/switch"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useState } from "react"

const storageAPI = "/api/admin/storage"
const maxSelection = 200
const sizeOptions = [
  { value: "0", label: "全部大小" },
  { value: "10485760", label: "≥10 MB" },
  { value: "52428800", label: "≥50 MB" },
  { value: "104857600", label: "≥100 MB" },
]
const activityOptions = [
  { value: "", label: "全部时间" },
  { value: "30", label: "30 天未活跃" },
  { value: "90", label: "90 天未活跃" },
]

type Action = "compact" | "delete"
type StorageSession = {
  session_id: string
  title: string
  user_id: string
  user_name: string
  last_active_at: string
  total_bytes: number
  jsonl_bytes: number
  tool_results_bytes: number
  run_spec_fields_bytes: number
  media_bytes: number
  running: boolean
  is_legacy_candidate: boolean
}
type Scan = {
  summary: { scanned_sessions: number; matched_sessions: number; total_bytes: number }
  items: StorageSession[]
  users: Array<{ id: string; name: string }>
}
type JobResult = {
  session_id: string
  status: "succeeded" | "skipped" | "failed"
  reason?: string
  freed_bytes: number
}
type Job = {
  job_id: string
  action: Action
  status: "running" | "completed" | "failed"
  total: number
  done: number
  succeeded: number
  skipped: number
  failed: number
  freed_bytes: number
  results: JobResult[]
}

const resultLabel: Record<JobResult["status"], string> = { succeeded: "成功", skipped: "跳过", failed: "失败" }
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })

function bytesLabel(bytes: number) {
  if (bytes === 0) return "0 B"
  const units = ["B", "KB", "MB", "GB", "TB"]
  const magnitude = Math.abs(bytes)
  const index = Math.min(Math.floor(Math.log(magnitude) / Math.log(1024)), units.length - 1)
  return `${(magnitude / 1024 ** index).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${units[index]}`
}

function releaseLabel(bytes: number) {
  return bytes < 0 ? `净增加 ${bytesLabel(bytes)}` : `净释放 ${bytesLabel(bytes)}`
}

const sessionTitle = (item: StorageSession) => item.title || "未命名会话"

export function StorageGovernancePanel() {
  const [minBytes, setMinBytes] = useState("10485760")
  const [inactiveDays, setInactiveDays] = useState("")
  const [user, setUser] = useState("")
  const [onlyLegacy, setOnlyLegacy] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [currentJob, setCurrentJob] = useState<{ id: string; total: number; action: Action; titles: Record<string, string> }>()
  const { confirm, dialog } = useConfirmDialog()

  const filters = new URLSearchParams({ min_bytes: minBytes, limit: "500" })
  if (inactiveDays) filters.set("inactive_days", inactiveDays)
  if (user) filters.set("user_id", user)
  if (onlyLegacy) filters.set("only_legacy", "true")
  const queryString = filters.toString()
  const scan = useQuery({
    queryKey: ["admin", "storage", "sessions", queryString],
    queryFn: ({ signal }) => apiFetch<Scan>(`${storageAPI}/sessions?${queryString}`, { signal }),
    refetchOnWindowFocus: false,
  })
  const progress = useQuery({
    queryKey: ["admin", "storage", "job", currentJob?.id],
    enabled: Boolean(currentJob),
    queryFn: ({ signal }) => apiFetch<Job>(`${storageAPI}/jobs/${currentJob?.id}`, { signal }),
    refetchIntervalInBackground: true,
    refetchInterval: ({ state }) => state.error || (state.data && state.data.status !== "running") ? false : 1000,
  })
  const start = useMutation({
    mutationFn: ({ action, items }: { action: Action; items: StorageSession[] }) =>
      apiFetch<{ job_id: string; total: number }>(`${storageAPI}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_ids: items.map((item) => item.session_id), ...(action === "delete" ? { confirm: true } : {}) }),
      }),
    onSuccess: (result, { action, items }) => {
      setCurrentJob({
        id: result.job_id,
        total: result.total,
        action,
        titles: Object.fromEntries(items.map((item) => [item.session_id, sessionTitle(item)])),
      })
      setSelected([])
    },
  })

  const job = progress.data
  const jobMissing = progress.error instanceof BladeApiError && progress.error.status === 404
  const finishedID = job && job.status !== "running" ? job.job_id : undefined
  const { refetch } = scan
  useEffect(() => {
    if (finishedID) void refetch()
  }, [finishedID, refetch])

  const busy = start.isPending || Boolean(currentJob && !finishedID && !jobMissing)
  const items = scan.data?.items ?? []
  const eligible = items.filter((item) => !item.running)
  const chosen = eligible.filter((item) => selected.includes(item.session_id))
  const bulkSelection = eligible.slice(0, maxSelection)
  const allSelected = bulkSelection.length > 0 && bulkSelection.every((item) => selected.includes(item.session_id))
  const summary = scan.data?.summary

  async function submit(action: Action) {
    if (action === "delete") {
      const size = chosen.reduce((total, item) => total + item.total_bytes, 0)
      if (!await confirm({
        title: "永久删除选中的会话？",
        description: `将删除 ${chosen.length} 个会话（列表合计 ${bytesLabel(size)}）及各自的默认工作文件夹。删除后无法恢复。公用文件夹会保留。`,
        confirmText: "永久删除",
        destructive: true,
      })) return
    }
    start.mutate({ action, items: chosen })
  }

  return (
    <div className="mx-auto max-w-7xl space-y-5 p-4 sm:p-6 lg:p-8">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[
          ["扫描会话总数", summary?.scanned_sessions.toLocaleString("zh-CN")],
          ["符合筛选的会话", summary?.matched_sessions.toLocaleString("zh-CN")],
          ["会话记录总占用", summary && bytesLabel(summary.total_bytes)],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border bg-card p-4">
            <div className="text-sm text-muted-foreground">{label}</div>
            <div className="mt-2 text-2xl font-semibold tabular-nums">{value ?? "—"}</div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <OptionSelect aria-label="最小体积" value={minBytes} options={sizeOptions} onValueChange={(value) => { setMinBytes(value); setSelected([]) }} />
        <OptionSelect aria-label="最后活跃时间" value={inactiveDays} options={activityOptions} onValueChange={(value) => { setInactiveDays(value); setSelected([]) }} />
        <OptionSelect aria-label="所属用户" value={user} options={[
          { value: "", label: "全部用户" },
          ...(scan.data?.users ?? []).map((item) => ({ value: item.id, label: item.name })),
        ]} onValueChange={(value) => { setUser(value); setSelected([]) }} />
        <div className="flex items-center gap-2 text-sm">
          <Switch id="storage-legacy-filter" checked={onlyLegacy} onCheckedChange={(value) => { setOnlyLegacy(value); setSelected([]) }} />
          <label htmlFor="storage-legacy-filter">仅看旧格式</label>
        </div>
        <Button type="button" variant="outline" className="sm:ml-auto" disabled={scan.isFetching} onClick={() => { setSelected([]); void refetch() }}>
          {scan.isFetching ? "扫描中…" : "重新扫描"}
        </Button>
      </div>
      {scan.isError && <p role="alert" className="text-sm text-destructive">扫描未完成，请重新扫描。</p>}

      <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3">
        <span className="mr-auto text-sm text-muted-foreground">已选 {chosen.length} 个会话{chosen.length === maxSelection ? "（已达单次上限）" : ""}</span>
        <Button type="button" disabled={!chosen.length || busy || scan.isFetching} onClick={() => void submit("compact")}>一键整理瘦身（无损）</Button>
        <Button type="button" variant="destructive" disabled={!chosen.length || busy || scan.isFetching} onClick={() => void submit("delete")}>清理删除选中</Button>
      </div>
      {start.isError && <p role="alert" className="text-sm text-destructive">{start.error.message || "任务启动失败，请稍后重试。"}</p>}

      {currentJob && (
        <section aria-label="存储任务进度" className="space-y-3 rounded-xl border bg-card p-4">
          <div className="flex flex-wrap justify-between gap-2 text-sm font-medium">
            <span>{currentJob.action === "compact" ? "整理瘦身" : "清理删除"}{jobMissing ? "记录已过期" : job?.status === "failed" ? "失败" : finishedID ? "完成" : "进行中"}</span>
            <span>{job?.done ?? 0} / {currentJob.total}</span>
          </div>
          <progress aria-label="已处理会话" value={job?.done ?? 0} max={currentJob.total} className="h-2 w-full accent-primary" />
          {progress.isError && !jobMissing && (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span>暂时无法获取任务进度。</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void progress.refetch()}>重试</Button>
            </div>
          )}
          {job && (
            <>
              <output className="block text-sm text-muted-foreground">成功 {job.succeeded} · 跳过 {job.skipped} · 失败 {job.failed} · {releaseLabel(job.freed_bytes)}</output>
              {job.results.length > 0 && <ul className="max-h-52 divide-y overflow-y-auto text-sm">
                {job.results.map((result) => <li key={result.session_id} className="flex flex-wrap justify-between gap-x-3 py-2">
                  <span className="min-w-0 break-all">{currentJob.titles[result.session_id] || result.session_id}</span>
                  <span className={result.status === "failed" ? "text-destructive" : "text-muted-foreground"}>{resultLabel[result.status]} · {result.reason || releaseLabel(result.freed_bytes)}</span>
                </li>)}
              </ul>}
            </>
          )}
        </section>
      )}

      <div className="overflow-x-auto rounded-xl border bg-card">
        <table aria-label="会话存储占用" className="w-full min-w-[750px] text-left text-sm">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th scope="col" className="w-12 px-4 py-3">
                <input type="checkbox" aria-label="批量选择可处理会话（最多 200 个）" checked={allSelected} disabled={!eligible.length || busy || scan.isFetching} onChange={() => setSelected(allSelected ? [] : bulkSelection.map((item) => item.session_id))} />
              </th>
              <th scope="col" className="px-3 py-3 font-medium">会话标题</th>
              <th scope="col" className="px-3 py-3 font-medium">所属用户</th>
              <th scope="col" className="px-3 py-3 font-medium">最后活跃</th>
              <th scope="col" className="px-3 py-3 font-medium">总占用</th>
              <th scope="col" className="px-3 py-3 font-medium">状态</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {items.map((item) => {
              const checked = selected.includes(item.session_id) && !item.running
              const timestamp = new Date(item.last_active_at)
              return <tr key={item.session_id} className={item.running ? "text-muted-foreground" : ""}>
                <td className="px-4 py-3"><input type="checkbox" aria-label={`选择 ${sessionTitle(item)}`} checked={checked} disabled={item.running || busy || scan.isFetching || (!checked && chosen.length >= maxSelection)} onChange={() => setSelected((prev) => checked ? prev.filter((id) => id !== item.session_id) : [...prev, item.session_id])} /></td>
                <th scope="row" className="max-w-64 break-words px-3 py-3 font-medium">{sessionTitle(item)}</th>
                <td className="max-w-40 break-words px-3 py-3">{item.user_name || "—"}</td>
                <td className="whitespace-nowrap px-3 py-3">{Number.isNaN(timestamp.getTime()) ? "—" : dateFormat.format(timestamp)}</td>
                <td className="whitespace-nowrap px-3 py-3 tabular-nums">{bytesLabel(item.total_bytes)}
                  <div className="mt-1 text-xs text-muted-foreground">日志 {bytesLabel(item.jsonl_bytes)} · 外置 {bytesLabel(item.tool_results_bytes + item.run_spec_fields_bytes)} · 媒体 {bytesLabel(item.media_bytes)}</div>
                </td>
                <td className="whitespace-nowrap px-3 py-3"><span className={`rounded-full px-2 py-1 text-xs ${item.is_legacy_candidate && !item.running ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}>{item.running ? "运行中" : item.is_legacy_candidate ? "可整理瘦身" : "正常"}</span></td>
              </tr>
            })}
            {!items.length && !scan.isFetching && !scan.isError && <tr><td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">没有符合条件的会话</td></tr>}
          </tbody>
        </table>
      </div>
      {summary && summary.matched_sessions > items.length && <p className="text-sm text-muted-foreground">已显示占用最大的 {items.length} 个会话，可缩小筛选范围查看其余会话。</p>}
      {dialog}
    </div>
  )
}
