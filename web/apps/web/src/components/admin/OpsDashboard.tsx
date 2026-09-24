import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { BarChart3, RefreshCw, Play, Settings2 } from "lucide-react"
import { Fragment, useEffect, useRef, useState } from "react"
import { apiFetch } from "@/agent/api/client"
import { queryKeys } from "@/lib/query-keys"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { Button } from "@blade-hq/ui/composites/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"
import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/composites/toggle-group"

type Range = { start?: string; end?: string }
type Session = {
  id: string
  title?: string
  user_id?: string
  created_at?: string
  updated_at?: string
}
type Item = Record<string, unknown>
type ListResponse = { items: Item[] }
type Overview = {
  analyzed: boolean
  latest_batch?: {
    id?: string
    finished_at?: string
    started_at?: string
    session_count?: number
    status?: string
  }
  latest_run?: { status?: string; error?: string }
  coverage?: {
    analyzed_sessions?: number
    total_sessions?: number
    uninspected_note?: string
  }
}
type Settings = {
  auto_enabled: boolean
  run_at_utc: string
  run_at_beijing: string
}
const tabs = [["tasks", "任务类型"], ["capabilities", "能力使用"], ["issues", "问题清单"], ["detours", "绕弯会话"], ["compare", "批次对比"], ["manage", "分析管理"]] as const
type Tab = typeof tabs[number][0]
const queryString = ({ start, end }: Range) =>
  start || end
    ? `?${new URLSearchParams({ ...(start ? { start } : {}), ...(end ? { end } : {}) })}`
    : ""

function SessionList({ sessions }: { sessions: Session[] }) {
  const [showAll, setShowAll] = useState(false)
  if (!sessions.length)
    return (
      <span className="text-muted-foreground">暂无贡献会话</span>
    )
  return (
    <div className="flex max-h-48 flex-col gap-2 overflow-y-auto">
      {(showAll ? sessions : sessions.slice(0, 3)).map((session) => (
        <span key={session.id} className="inline-flex min-w-0 items-center gap-1">
          <a
            className="min-w-0 text-primary underline"
            href={`/history/${encodeURIComponent(session.id)}`}
          >
            <span className="inline-block max-w-full truncate align-bottom" title="会话标题已隐藏详情">
              {session.title || "未命名会话"}
            </span>
          </a>
          <a
            className="shrink-0 whitespace-nowrap text-xs text-muted-foreground underline"
            href={`/debug/${encodeURIComponent(session.id)}`}
          >
            调试
          </a>
        </span>
      ))}
      {sessions.length > 3 && <Button type="button" className="text-left text-xs text-primary underline" onClick={() => setShowAll(!showAll)}>{showAll ? "收起会话" : `查看全部 ${sessions.length} 个会话`}</Button>}
    </div>
  )
}

function Table({
  items,
  columns,
}: {
  items: Item[]
  columns: Array<[string, string]>
}) {
  const [page, setPage] = useState(0)
  const [expanded, setExpanded] = useState<string | null>(null)
  const detail = useQuery({
    queryKey: queryKeys.admin.ops.sessionDetails(expanded),
    queryFn: () => apiFetch<{ items: Session[] }>(expanded!),
    enabled: Boolean(expanded),
  })
  const currentPage = Math.min(page, Math.max(0, Math.ceil(items.length / 20) - 1))
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-left text-sm leading-6">
        <thead className="bg-muted/50">
          <tr>
            {columns.map(([key, label]) => (
              <th key={key} className="px-3 py-2 font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.slice(currentPage * 20, (currentPage + 1) * 20).map((item, index) => (
            <Fragment key={String(item.id ?? item.name ?? index)}>
              <tr className="border-t border-border">
                {columns.map(([key]) => (
                  <td key={key} className="min-w-24 max-w-sm break-words px-3 py-3 align-top">
                    {key === "__link" && item.__link ? (
                      <Button
                        type="button"
                        className="text-primary underline"
                        onClick={() => setExpanded(expanded === item.__link ? null : String(item.__link))}
                      >
                        {expanded === item.__link && detail.isPending
                          ? "加载中…"
                          : expanded === item.__link
                            ? "收起"
                            : "查看会话"}
                      </Button>
                    ) : key === "sessions" ? (
                      <SessionList
                        sessions={
                          (item.sessions as Session[] | undefined) ?? []
                        }
                      />
                    ) : (
                      key === "failure_rate"
                        ? `${(Number(item[key] ?? 0) * 100).toFixed(1)}%`
                        : ["started_at", "finished_at", "updated_at", "created_at"].includes(key) && item[key]
                          ? new Date(String(item[key])).toLocaleString()
                          : <CellText value={String(item[key] ?? "—")} />
                    )}
                  </td>
                ))}
              </tr>
              {expanded === item.__link && item.__link ? (
                <tr
                  key={`${String(item.id ?? item.name ?? index)}-details`}
                  className="border-t border-border bg-muted/20"
                >
                  <td colSpan={columns.length} className="px-3 py-3">
                    {detail.isPending ? "正在加载会话…" : detail.isError ? <Button type="button" onClick={() => void detail.refetch()}>会话加载失败，点击重试</Button> : <SessionList sessions={detail.data?.items ?? []} />}
                  </td>
                </tr>
              ) : null}
            </Fragment>
          ))}
          {!items.length && <tr><td colSpan={columns.length} className="p-8 text-center text-muted-foreground">暂无记录</td></tr>}
        </tbody>
      </table>
      {items.length > 20 && <div className="flex items-center justify-end gap-3 border-t p-3 text-sm">
        <span>共 {items.length} 条 · 第 {currentPage + 1} / {Math.ceil(items.length / 20)} 页</span>
        <Button type="button" disabled={currentPage === 0} className="rounded border px-3 py-1 disabled:opacity-40" onClick={() => { setPage(currentPage - 1); setExpanded(null) }}>上一页</Button>
        <Button type="button" disabled={(currentPage + 1) * 20 >= items.length} className="rounded border px-3 py-1 disabled:opacity-40" onClick={() => { setPage(currentPage + 1); setExpanded(null) }}>下一页</Button>
      </div>}
    </div>
  )
}

function CellText({ value }: { value: string }) {
  if (value.length <= 100) return <span>{value}</span>
  return <details><summary className="cursor-pointer text-muted-foreground"><span className="line-clamp-3">{value.slice(0, 100)}…</span><span className="text-primary">展开全文</span></summary><p className="mt-2 whitespace-pre-wrap">{value}</p></details>
}

export function OpsDashboard() {
  const [tab, setTab] = useState<Tab>("tasks")
  const previousStatus = useRef<string | undefined>(undefined)
  const [range, setRange] = useState<Range>({})
  const [startInput, setStartInput] = useState("")
  const [endInput, setEndInput] = useState("")
  const [auto, setAuto] = useState(false)
  const [time, setTime] = useState("19:00")
  const suffix = queryString(range)
  const client = useQueryClient()
  const overview = useQuery({
    queryKey: queryKeys.admin.ops.overview(suffix),
    queryFn: () => apiFetch<Overview>(`/api/admin/ops/overview${suffix}`),
    refetchInterval: (query) =>
      query.state.data?.latest_run?.status === "running" ? 2_000 : false,

  })
  const tasks = useQuery({
    enabled: tab === "tasks",
    queryKey: queryKeys.admin.ops.list("tasks", suffix),
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/tasks${suffix}`),
  })
  const capabilities = useQuery({
    enabled: tab === "capabilities",
    queryKey: queryKeys.admin.ops.list("capabilities", suffix),
    queryFn: () =>
      apiFetch<ListResponse>(`/api/admin/ops/capabilities${suffix}`),
  })
  const issues = useQuery({
    enabled: tab === "issues",
    queryKey: queryKeys.admin.ops.list("issues", suffix),
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/issues${suffix}`),
  })
  const detours = useQuery({
    enabled: tab === "detours",
    queryKey: queryKeys.admin.ops.list("detours", suffix),
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/detours${suffix}`),
  })
  const compare = useQuery({
    enabled: tab === "compare",
    queryKey: queryKeys.admin.ops.list("compare", suffix),
    queryFn: () => apiFetch<ListResponse>(`/api/admin/ops/compare${suffix}`),
  })
  const tags = useQuery({
    enabled: tab === "manage",
    queryKey: queryKeys.admin.ops.tags,
    queryFn: () => apiFetch<ListResponse>("/api/admin/ops/tags"),
  })
  const settings = useQuery({
    enabled: tab === "manage",
    queryKey: queryKeys.admin.ops.settings,
    queryFn: () => apiFetch<Settings>("/api/admin/ops/settings"),
  })
  const batches = useQuery({
    enabled: tab === "manage",
    queryKey: queryKeys.admin.ops.batches,
    queryFn: () => apiFetch<ListResponse>("/api/admin/ops/batches"),
    refetchInterval: overview.data?.latest_run?.status === "running" ? 5_000 : false,
  })
  useEffect(() => {
    if (settings.data) {
      setAuto(settings.data.auto_enabled)
      setTime(settings.data.run_at_utc)
    }
  }, [settings.data])
  const trigger = useMutation({
    mutationFn: () =>
      apiFetch<{ batch_id: string }>(`/api/admin/ops/trigger${suffix}`, {
        method: "POST",
      }),
    onSuccess: () => {
      // overview 的 key 带筛选后缀，按不带后缀的前缀失效所有筛选下的概况
      void client.invalidateQueries({ queryKey: queryKeys.admin.ops.overviewAll })
      void client.invalidateQueries({ queryKey: queryKeys.admin.ops.batches })
    },
  })
  const save = useMutation({
    mutationFn: () =>
      apiFetch<Settings>("/api/admin/ops/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_enabled: auto, run_at_utc: time }),
      }),
    onSuccess: () => settings.refetch(),
  })
  const tagMutation = useMutation({
    mutationFn: ({
      path,
      method,
      body,
    }: {
      path: string
      method: string
      body?: unknown
    }) =>
      apiFetch(path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.admin.ops.tags }),
  })
  useEffect(() => {
    const status = overview.data?.latest_run?.status
    // 分析结束后失效全部结果数据（不含分析设置，免得冲掉正在编辑的设置表单）
    if (previousStatus.current === "running" && status && status !== "running")
      void client.invalidateQueries({ queryKey: queryKeys.admin.ops.results })
    previousStatus.current = status
  }, [client, overview.data?.latest_run?.status])
  const data = overview.data
  const latestRunStatus = data?.latest_run?.status
  const taskItems = (tasks.data?.items ?? []).map((item) => ({
    ...item,
    __link: `/api/admin/ops/tasks/${encodeURIComponent(String(item.name))}/sessions${suffix}`,
  }))
  const capabilityItems = (capabilities.data?.items ?? []).map((item) => ({
    ...item,
    __link: `/api/admin/ops/capabilities/${encodeURIComponent(String(item.name))}/sessions${suffix}`,
  }))
  const detourItems = (detours.data?.items ?? []).map((item) => ({
    ...item,
    sessions: [
      {
        id: String(item.id),
        title: String(item.title ?? item.id),
        user_id: String(item.user_id ?? ""),
      },
    ],
  }))
  const formatValue = (value: unknown) => {
    if (typeof value !== "string") return value
    const timestamp = Date.parse(value)
    return Number.isNaN(timestamp) ? value : new Date(timestamp).toLocaleString()
  }
  return (
    <div className="mx-auto max-w-[1440px] space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">会话洞察</h2>
          <p className="text-sm text-muted-foreground">
            由智能体抽样分析已完成的会话，覆盖率见批次信息。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm">
            起始{" "}
            <input
              type="datetime-local"
              className="ml-1 rounded border bg-transparent px-2 py-1"
              value={startInput}
              onChange={(e) => {
                setStartInput(e.target.value)
                setRange((r) => ({
                  ...r,
                  start: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : undefined,
                }))
              }}
            />
          </label>
          <label className="text-sm">
            结束{" "}
            <input
              type="datetime-local"
              className="ml-1 rounded border bg-transparent px-2 py-1"
              value={endInput}
              onChange={(e) => {
                setEndInput(e.target.value)
                setRange((r) => ({
                  ...r,
                  end: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : undefined,
                }))
              }}
            />
          </label>
          <Button
            type="button"
            className="inline-flex min-w-0 items-center gap-1 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
            disabled={trigger.isPending || latestRunStatus === "running"}
            onClick={() => trigger.mutate()}
          >
            <Play size={14} />
            手动分析
          </Button>
        </div>
      </div>
      {latestRunStatus === "running" ? (
        <p className="rounded-md bg-muted px-3 py-2 text-sm">
          分析正在进行，完成后会自动刷新所有结果。
        </p>
      ) : null}
      {/* 分类之间共用概况与部分区块（「管理」的内容分在两处），不是一一对应的页签面板，
          用单选分段而不是 Tabs：Tabs 会给每个触发器声明一个并不存在的 tabpanel。 */}
      <ToggleGroup
        type="single"
        aria-label="洞察分类"
        value={tab}
        onValueChange={(value) => value && setTab(value as Tab)}
        className="flex gap-1 overflow-x-auto border-b"
      >
        {tabs.map(([id, label]) => <ToggleGroupItem key={id} value={id} className={`shrink-0 border-b-2 px-4 py-3 text-sm ${tab === id ? "border-primary font-semibold text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{label}</ToggleGroupItem>)}
      </ToggleGroup>
      {trigger.isError && <p role="alert" className="text-sm text-destructive">分析启动失败：{trigger.error.message}</p>}
      {tab === "manage" && <section className="rounded-lg border border-border p-4">
        <h3 className="mb-2 font-semibold">分析任务</h3>
        {batches.isError ? <p className="text-sm text-destructive">任务列表加载失败，请稍后重试。</p> : (
          <div className="max-h-64 space-y-1 overflow-y-auto text-sm">
            {(batches.data?.items ?? []).map((batch) => (
              <div key={String(batch.id)} className="flex flex-wrap gap-x-4 gap-y-1 border-t py-2 first:border-t-0">
                <span>{String(formatValue(batch.started_at))}</span><span>{String(batch.trigger_type) === "daily" ? "自动" : "手动"}</span>
                <span>{{running: "分析中", completed: "已完成", failed: "失败", interrupted: "已中断"}[String(batch.status)] ?? String(batch.status)}</span><span>{String(batch.session_count ?? 0)} 个会话</span>
                {batch.error ? <span className="text-destructive">{String(batch.error)}</span> : null}
              </div>
            ))}
            {!batches.data?.items?.length ? <span className="text-muted-foreground">暂无任务记录</span> : null}
          </div>
        )}
      </section>}
      {overview.isPending ? <p className="p-8 text-center text-muted-foreground">正在加载分析概况…</p> : overview.isError ? <Button type="button" onClick={() => void overview.refetch()}>概况加载失败，点击重试</Button> : !data?.analyzed ? (
        <div className="rounded-lg border border-dashed border-border p-8 text-center">
          <p className="font-medium">尚未分析</p>
          <p className="mt-1 text-sm text-muted-foreground">
            当前筛选范围还没有分析结果。可在确认范围后手动发起分析。
          </p>
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat
              label="最近分析"
              value={formatValue(data.latest_batch?.finished_at || data.latest_batch?.started_at)}
            />
            <Stat label="覆盖会话" value={data.latest_batch?.session_count} />
            <Stat
              label="已细看"
              value={`${data.coverage?.analyzed_sessions ?? 0} / ${data.coverage?.total_sessions ?? 0}`}
            />
          </div>
          {data.coverage?.uninspected_note ? (
            <p className="rounded-md bg-muted px-3 py-2 text-sm">
              {data.coverage.uninspected_note}
            </p>
          ) : null}
          {tab === "tasks" && <section>
            <h3 className="mb-2 flex items-center gap-2 font-semibold">
              <BarChart3 size={16} />
              任务类型
            </h3>
            {tasks.isPending ? <p className="p-8 text-muted-foreground">正在加载…</p> : tasks.isError ? <Button type="button" onClick={() => void tasks.refetch()}>加载失败，点击重试</Button> : <Table key={suffix}
              items={taskItems}
              columns={[
                ["name", "类型"],
                ["session_count", "会话数"],
                ["__link", "相关会话"],
              ]}
            />}
          </section>}
          {tab === "capabilities" && <section>
            <h3 className="mb-2 font-semibold">能力使用</h3>
            {capabilities.isPending ? <p className="p-8 text-muted-foreground">正在加载…</p> : capabilities.isError ? <Button type="button" onClick={() => void capabilities.refetch()}>加载失败，点击重试</Button> : <Table key={suffix}
              items={capabilityItems}
              columns={[
                ["name", "能力（别名保持原样）"],
                ["session_count", "会话数"],
                ["__link", "相关会话"],
              ]}
            />}
          </section>}
          {tab === "issues" && <section>
            <h3 className="mb-2 font-semibold">问题清单</h3>
            {issues.isPending ? <p className="p-8 text-muted-foreground">正在加载…</p> : issues.isError ? <Button type="button" onClick={() => void issues.refetch()}>加载失败，点击重试</Button> : <Table key={suffix}
              items={issues.data?.items ?? []}
              columns={[
                ["tag", "标签"],
                ["description", "问题"],
                ["root_cause", "根因"],
                ["verification", "验证结论"],
                ["impact_count", "影响次数"],
                ["sessions", "贡献会话"],
              ]}
            />}
          </section>}
          {tab === "detours" && <section>
            <h3 className="mb-2 font-semibold">绕弯会话</h3>
            {detours.isPending ? <p className="p-8 text-muted-foreground">正在加载…</p> : detours.isError ? <Button type="button" onClick={() => void detours.refetch()}>加载失败，点击重试</Button> : <Table key={suffix}
              items={detourItems}
              columns={[
                ["title", "会话"],
                ["user_id", "用户"],
                ["updated_at", "时间"],
                ["stuck_at", "卡在哪"],
                ["sessions", "历史"],
              ]}
            />}
          </section>}
          {tab === "compare" && <section>
            <h3 className="mb-2 font-semibold">跨批次与版本对比</h3>
            {compare.isPending ? <p className="p-8 text-muted-foreground">正在加载…</p> : compare.isError ? <Button type="button" onClick={() => void compare.refetch()}>加载失败，点击重试</Button> : <Table key={suffix}
              items={compare.data?.items ?? []}
              columns={[
                ["started_at", "批次"],
                ["ba_version", "BA 版本"],
                ["sandbox_version", "沙盒版本"],
                ["session_count", "会话数"],
                ["inspected", "已细看"],
                ["detours", "绕弯数"],
                ["failure_count", "失败事件"],
                ["failure_rate", "失败率"],
              ]}
            />}
          </section>}
        </>
      )}
      {tab === "manage" && <>
      {tags.isPending ? <p>正在加载标签…</p> : tags.isError ? <Button type="button" onClick={() => void tags.refetch()}>标签加载失败，点击重试</Button> : <TagManager
        tags={tags.data?.items ?? []}
        onAction={(action) => tagMutation.mutate(action)}
        pending={tagMutation.isPending}
      />}
      {(save.isError || tagMutation.isError) && <p role="alert" className="text-destructive">操作失败，请重试。</p>}
      <section className="rounded-lg border border-border p-4">
        <h3 className="mb-3 flex items-center gap-2 font-semibold">
          <Settings2 size={16} />
          自动分析设置
        </h3>
        {settings.isError && <Button type="button" onClick={() => void settings.refetch()}>设置加载失败，点击重试</Button>}
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={auto}
              onChange={(e) => setAuto(e.target.checked)}
            />
            每日自动分析
          </label>
          <label>
            运行时间（UTC）{" "}
            <input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              className="ml-1 rounded border bg-transparent px-2 py-1"
            />
          </label>
          <span className="text-muted-foreground">
            北京时间：{settings.data?.run_at_beijing || "—"}
          </span>
          <Button
            type="button"
            className="rounded-md border px-3 py-1.5"
            disabled={save.isPending || !settings.data}
            onClick={() => save.mutate()}
          >
            <RefreshCw size={14} className="mr-1 inline" />
            保存
          </Button>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          建议设在北京时间 02:00–07:00（UTC
          18:00–23:00）。实测这段时间几乎没有用户在使用；北京时间 00:00
          前后反而是高峰。
        </p>
      </section>
      </>}
    </div>
  )
}

type TagDialog = { kind: "rename" | "merge" | "delete"; tag: Item } | null

function TagManager({
  tags,
  onAction,
  pending,
}: {
  tags: Item[]
  onAction: (action: { path: string; method: string; body?: unknown }) => void
  pending: boolean
}) {
  const [dialog, setDialog] = useState<TagDialog>(null)
  const [draft, setDraft] = useState("")
  const open = (kind: "rename" | "merge" | "delete", tag: Item) => {
    setDraft(kind === "rename" ? String(tag.name) : "")
    setDialog({ kind, tag })
  }
  const close = () => setDialog(null)
  const submitInput = () => {
    if (!dialog) return
    const value = draft.trim()
    if (dialog.kind === "rename" && value) {
      onAction({
        path: `/api/admin/ops/tags/${dialog.tag.id}`,
        method: "PATCH",
        body: { name: value },
      })
      close()
    }
    if (dialog.kind === "merge" && value && Number.isInteger(Number(value))) {
      onAction({
        path: `/api/admin/ops/tags/${dialog.tag.id}/merge`,
        method: "POST",
        body: { target_id: Number(value) },
      })
      close()
    }
  }
  const inputDialogOpen = dialog?.kind === "rename" || dialog?.kind === "merge"
  return (
    <section>
      <h3 className="mb-2 font-semibold">标签管理</h3>
      <div className="max-h-[32rem] overflow-auto rounded-lg border border-border">
        <table className="w-full text-left text-sm">
          <thead className="bg-muted/50">
            <tr>
              {["名称", "类型", "描述", "来源", "操作"].map((label) => (
                <th key={label} className="px-3 py-2 font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tags.map((tag) => (
              <tr
                key={String(tag.id)}
                className="border-t border-border"
              >
                <td className="px-3 py-2">{String(tag.name)}</td>
                <td className="px-3 py-2">{String(tag.type)}</td>
                <td className="px-3 py-2">{String(tag.description ?? "")}</td>
                <td className="px-3 py-2">{String(tag.source ?? "")}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      className="underline"
                      disabled={pending}
                      onClick={() => open("rename", tag)}
                    >
                      重命名
                    </Button>
                    <Button
                      type="button"
                      className="underline"
                      disabled={pending}
                      onClick={() => open("merge", tag)}
                    >
                      合并
                    </Button>
                    <Button
                      type="button"
                      className="text-destructive underline"
                      disabled={pending}
                      onClick={() => open("delete", tag)}
                    >
                      删除
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Dialog open={inputDialogOpen} onOpenChange={(next) => { if (!next) close() }}>
        <DialogContent className="max-w-sm">
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              submitInput()
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-base">
                {dialog?.kind === "merge" ? "合并标签" : "重命名标签"}
              </DialogTitle>
              <DialogDescription>
                {dialog?.kind === "merge"
                  ? `把“${String(dialog.tag.name)}”合并到另一个标签`
                  : `标签“${String(dialog?.tag.name ?? "")}”`}
              </DialogDescription>
            </DialogHeader>
            <label className="block space-y-1.5 text-sm">
              <span>{dialog?.kind === "merge" ? "目标标签 ID" : "新标签名称"}</span>
              <input
                value={draft}
                inputMode={dialog?.kind === "merge" ? "numeric" : undefined}
                onChange={(event) => setDraft(event.target.value)}
                className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm"
              />
            </label>
            <DialogFooter>
              <Button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={close}>
                取消
              </Button>
              <Button
                type="submit"
                className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
                disabled={
                  pending ||
                  !draft.trim() ||
                  (dialog?.kind === "merge" && !Number.isInteger(Number(draft.trim())))
                }
              >
                确定
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog open={dialog?.kind === "delete"} onOpenChange={(next) => { if (!next) close() }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除标签</AlertDialogTitle>
            <AlertDialogDescription>
              {`确定删除标签“${String(dialog?.tag.name ?? "")}”？`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending}
              onClick={() => {
                if (dialog?.kind === "delete")
                  onAction({
                    path: `/api/admin/ops/tags/${dialog.tag.id}`,
                    method: "DELETE",
                  })
              }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function Stat({ label, value }: { label: string; value: unknown }) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 text-xl font-semibold">{String(value ?? "—")}</div>
    </div>
  )
}
